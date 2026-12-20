import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeVerificationDoi,
  verifyPublication,
} from "./publicationVerificationService.js";

const DOI = "10.1234/nira.2024.001";
const BASE_RECORD = {
  doi: DOI,
  pmid: "12345678",
  pmcid: "PMC1234567",
  title: "A consistent publication title",
  authors: [{ name: "Ada Lovelace" }, { name: "Grace Hopper" }],
  journal: "Journal of Evidence",
  publisher: "Evidence Press",
  publicationDate: { year: "2024", month: "03", day: "05" },
};

function providerMocks(overrides = {}) {
  return {
    pubmed: async () => ({ articles: [{ ...BASE_RECORD }] }),
    europepmc: async () => ({ articles: [{ ...BASE_RECORD }] }),
    crossref: async () => ({ articles: [{ ...BASE_RECORD }] }),
    ...overrides,
  };
}

test("verifies consistent publication metadata and a shared DOI", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    { providers: providerMocks() },
  );

  assert.equal(result.status, "verified");
  assert.equal(result.identity.basis, "doi");
  assert.equal(result.comparisons.find(({ field }) => field === "title").matches, true);
});

test("normalizes DOI URLs, doi: prefixes, case, and whitespace", async () => {
  assert.equal(normalizeVerificationDoi(`  HTTPS://doi.org/${DOI.toUpperCase()}  `), DOI);
  assert.equal(normalizeVerificationDoi(`doi: ${DOI.toUpperCase()}`), DOI);

  const result = await verifyPublication(
    { doi: ` https://doi.org/${DOI.toUpperCase()} ` },
    {
      providers: providerMocks({
        pubmed: async () => ({
          articles: [{
            ...BASE_RECORD,
            doi: `https://doi.org/${DOI}`,
            publicationDate: { year: "2024", month: "Mar", day: "05" },
          }],
        }),
        europepmc: async () => ({ articles: [{ ...BASE_RECORD, doi: `doi:${DOI}` }] }),
      }),
    },
  );
  assert.equal(result.status, "verified");
  assert.equal(result.comparisons.find(({ field }) => field === "doi").matches, true);
});

test("reports different DOI values as a metadata conflict", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        crossref: async () => ({
          articles: [{ ...BASE_RECORD, doi: "10.9999/other-publication" }],
        }),
      }),
    },
  );

  assert.equal(result.status, "metadata_conflict");
  assert.equal(result.comparisons.find(({ field }) => field === "doi").conflict, true);
});

test("reports conflicting publication titles", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        crossref: async () => ({
          articles: [{ ...BASE_RECORD, title: "A different publication title" }],
        }),
      }),
    },
  );

  assert.equal(result.status, "metadata_conflict");
  assert.equal(result.comparisons.find(({ field }) => field === "title").conflict, true);
});

test("does not treat absent DOI values as a DOI match", async () => {
  const noDoiRecord = { ...BASE_RECORD, doi: null };
  const result = await verifyPublication(
    { pmid: "12345678" },
    {
      providers: providerMocks({
        pubmed: async () => ({ articles: [{ ...noDoiRecord }] }),
        europepmc: async () => ({ articles: [{ ...noDoiRecord }] }),
      }),
    },
  );

  assert.equal(result.status, "verified");
  assert.equal(result.identity.basis, "pmid");
  assert.equal(result.comparisons.find(({ field }) => field === "doi").matches, null);
});

test("connects PMCID lookups through the PMID returned by Europe PMC", async () => {
  const record = { ...BASE_RECORD, doi: null };
  const result = await verifyPublication(
    { pmcid: "pmc1234567" },
    {
      providers: providerMocks({
        pubmed: async () => ({ articles: [{ ...record }] }),
        europepmc: async () => ({ articles: [{ ...record }] }),
      }),
    },
  );

  assert.equal(result.status, "verified");
  assert.equal(result.identity.basis, "pmid");
});

test("returns a partial match when a provider has no publication record", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        crossref: async () => ({ articles: [] }),
      }),
    },
  );

  assert.equal(result.status, "partial_match");
  assert.equal(result.providers.find(({ sourceProvider }) => sourceProvider === "Crossref").status, "not_found");
});

test("reports conflicting publication dates", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        crossref: async () => ({
          articles: [{
            ...BASE_RECORD,
            publicationDate: { year: "2025", month: "03", day: "05" },
          }],
        }),
      }),
    },
  );

  assert.equal(result.status, "metadata_conflict");
  assert.equal(result.comparisons.find(({ field }) => field === "publicationDate").conflict, true);
});

test("keeps a partial result and source error when a provider fails", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        crossref: async () => {
          throw new Error(
            "upstream unavailable https://example.test/?api_key=SECRET Authorization: Bearer SECRET",
          );
        },
      }),
    },
  );

  assert.equal(result.status, "partial_match");
  const crossref = result.providers.find(({ sourceProvider }) => sourceProvider === "Crossref");
  assert.equal(crossref.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(crossref.errors), /SECRET/);
});

test("handles malformed provider responses without discarding other records", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        crossref: async () => ({ articles: null }),
      }),
    },
  );

  assert.equal(result.status, "partial_match");
  assert.equal(result.providers.find(({ sourceProvider }) => sourceProvider === "Crossref").status, "malformed_response");
});

test("returns unverified when no returned record establishes identity", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      providers: providerMocks({
        pubmed: async () => ({ articles: [{ title: "Unknown record" }] }),
        europepmc: async () => ({ articles: [{ title: "Unknown record" }] }),
        crossref: async () => ({ articles: [{ title: "Unknown record" }] }),
      }),
    },
  );

  assert.equal(result.status, "unverified");
  assert.equal(result.identity.established, false);
});

test("reports provider request timeouts", async () => {
  const result = await verifyPublication(
    { doi: DOI },
    {
      timeoutMs: 10,
      providers: providerMocks({
        crossref: () => new Promise(() => {}),
      }),
    },
  );

  assert.equal(result.status, "partial_match");
  assert.equal(result.providers.find(({ sourceProvider }) => sourceProvider === "Crossref").status, "timed_out");
});
