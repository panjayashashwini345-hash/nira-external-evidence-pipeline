import assert from "node:assert/strict";
import test from "node:test";
import { searchEvidenceWithFallback } from "./providerOrchestrationService.js";

const PROVIDER_KEYS = [
  "serpapi",
  "pubmed",
  "europepmc",
  "crossref",
  "indian-dermatology",
];

function successfulSearchers(overrides = {}) {
  const searchers = Object.fromEntries(PROVIDER_KEYS.map((key) => [
    key,
    async () => ({
      totalFound: 1,
      records: [{
        title: `Publication from ${key}`,
        doi: `10.1234/${key.replace(/[^a-z]/g, "")}`,
        sourceUrl: `https://example.org/${key}`,
      }],
    }),
  ]));
  return { ...searchers, ...overrides };
}

function providerResult(result, provider) {
  return result.providers.find((entry) => entry.provider === provider);
}

test("runs all five providers and returns a structured status for each", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: "all",
    providerSearchers: successfulSearchers(),
  });

  assert.equal(result.overallStatus, "success");
  assert.equal(result.providers.length, 5);
  assert.ok(result.providers.every((entry) => entry.status === "success"));
  assert.equal(result.returned, 5);
  assert.ok(result.records.some((record) =>
    record.originalMetadata.some(({ sourceProvider }) => sourceProvider === "SerpApi")
  ));
});

test("keeps successful provider records when one provider fails", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["pubmed", "crossref"],
    retries: 0,
    providerSearchers: successfulSearchers({
      crossref: async () => {
        throw new Error("Crossref request failed: HTTP 503");
      },
    }),
  });

  assert.equal(result.overallStatus, "partial_success");
  assert.equal(providerResult(result, "pubmed").status, "success");
  assert.equal(providerResult(result, "crossref").status, "failed");
  assert.equal(providerResult(result, "crossref").errorCategory, "server_error");
  assert.equal(result.records.length, 1);
  assert.equal(providerResult(result, "serpapi").status, "skipped");
});

test("reports multiple failures without discarding provider-level statuses", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["pubmed", "europepmc", "crossref"],
    retries: 0,
    providerSearchers: successfulSearchers({
      pubmed: async () => { throw new Error("HTTP 400 Bad request"); },
      europepmc: async () => { throw new Error("HTTP 403 Forbidden"); },
      crossref: async () => { throw new Error("HTTP 503 unavailable"); },
    }),
  });

  assert.equal(result.overallStatus, "failed");
  assert.equal(result.success, false);
  assert.equal(result.records.length, 0);
  assert.deepEqual(
    result.providers.filter((entry) => entry.status !== "skipped")
      .map((entry) => entry.status),
    ["failed", "failed", "failed"],
  );
  assert.equal(providerResult(result, "pubmed").errorCategory, "client_error");
  assert.equal(providerResult(result, "crossref").errorCategory, "server_error");
});

test("categorizes a request timeout", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["pubmed"],
    timeoutMs: 100,
    retries: 0,
    providerSearchers: {
      pubmed: () => new Promise(() => {}),
    },
  });

  assert.equal(providerResult(result, "pubmed").status, "timeout");
  assert.equal(providerResult(result, "pubmed").errorCategory, "timeout");
});

test("categorizes HTTP 429 as rate limited", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["crossref"],
    retries: 0,
    providerSearchers: {
      crossref: async () => {
        const error = new Error("Crossref request failed: HTTP 429");
        error.statusCode = 502;
        throw error;
      },
    },
  });

  assert.equal(providerResult(result, "crossref").status, "rate_limited");
  assert.equal(providerResult(result, "crossref").errorCategory, "rate_limited");
});

test("distinguishes a successful empty search from provider failure", async () => {
  const result = await searchEvidenceWithFallback("no matching publications", {
    providers: ["europepmc"],
    providerSearchers: {
      europepmc: async () => ({ totalFound: 0, records: [] }),
    },
  });

  assert.equal(result.overallStatus, "empty");
  assert.equal(result.success, true);
  assert.equal(providerResult(result, "europepmc").status, "empty");
  assert.equal(providerResult(result, "europepmc").errorCategory, null);
});

test("T12 discards all records from malformed provider responses", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["pubmed"],
    providerSearchers: {
      pubmed: async () => ({
        records: [{ title: "Valid result" }, null, {}],
      }),
    },
  });
  const provider = providerResult(result, "pubmed");

  assert.equal(result.overallStatus, "failed");
  assert.equal(provider.status, "failed");
  assert.equal(provider.errorCategory, "malformed_response");
  assert.equal(provider.resultCount, 0);
  assert.equal(result.records.length, 0);
});

test("retries a temporary server failure and succeeds on the next attempt", async () => {
  let calls = 0;
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["crossref"],
    retries: 1,
    retryDelayMs: 0,
    providerSearchers: {
      crossref: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("Crossref request failed: HTTP 503");
        }
        return {
          totalFound: 1,
          records: [{ title: "Recovered result", doi: "10.1234/recovered" }],
        };
      },
    },
  });
  const provider = providerResult(result, "crossref");

  assert.equal(provider.status, "success");
  assert.equal(provider.attempts, 2);
  assert.equal(provider.retryCount, 1);
  assert.equal(result.records.length, 1);
});

test("stops after the configured retry limit for network failures", async () => {
  let calls = 0;
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["pubmed"],
    retries: 2,
    retryDelayMs: 0,
    providerSearchers: {
      pubmed: async () => {
        calls += 1;
        throw new TypeError("fetch failed");
      },
    },
  });
  const provider = providerResult(result, "pubmed");

  assert.equal(calls, 3);
  assert.equal(provider.attempts, 3);
  assert.equal(provider.status, "failed");
  assert.equal(provider.errorCategory, "network_error");
});

test("does not retry permanent client errors and redacts credentials", async () => {
  let calls = 0;
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["serpapi"],
    retries: 2,
    retryDelayMs: 0,
    providerSearchers: {
      serpapi: async () => {
        calls += 1;
        throw new Error("SerpApi returned 401 api_key=TOPSECRET");
      },
    },
  });
  const provider = providerResult(result, "serpapi");

  assert.equal(calls, 1);
  assert.equal(provider.errorCategory, "client_error");
  assert.doesNotMatch(provider.message, /TOPSECRET/);
});

test("reports component failures from the Indian dermatology composite provider", async () => {
  const result = await searchEvidenceWithFallback("skin barrier", {
    providers: ["indian-dermatology"],
    providerSearchers: {
      "indian-dermatology": async () => ({
        totalFound: 1,
        records: [{ title: "Indian dermatology publication" }],
        componentFailures: [{
          source: "SerpApi",
          message: "SERPAPI_KEY=TOPSECRET missing",
        }],
      }),
    },
  });
  const provider = providerResult(result, "indian-dermatology");

  assert.equal(provider.status, "failed");
  assert.equal(provider.errorCategory, "partial_upstream_failures");
  assert.equal(provider.componentFailures.length, 1);
  assert.doesNotMatch(provider.componentFailures[0].message, /TOPSECRET/);
  assert.equal(result.records.length, 0);
});

test("validates query, selected providers, limits, timeout, and retry configuration", async () => {
  await assert.rejects(() => searchEvidenceWithFallback(" "), /valid search query/i);
  await assert.rejects(() => searchEvidenceWithFallback("query", { providers: ["unknown"] }), /unsupported provider/i);
  await assert.rejects(() => searchEvidenceWithFallback("query", { limit: 0 }), /limit must be an integer/i);
  await assert.rejects(() => searchEvidenceWithFallback("query", { timeoutMs: 50 }), /timeoutMs must be an integer/i);
  await assert.rejects(() => searchEvidenceWithFallback("query", { retries: 3 }), /retries must be an integer/i);
});
