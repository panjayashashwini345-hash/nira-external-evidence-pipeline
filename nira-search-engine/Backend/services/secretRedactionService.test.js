import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { normalizeEvidenceRecord } from "./evidenceNormalizationService.js";
import { searchGoogle } from "./searchService.js";
import {
  redactSecretText,
  sanitizeUntrustedData,
} from "./secretRedactionService.js";
import { extractScientificEvidence } from "./scientificEvidenceService.js";

const SYNTHETIC_SECRET = "NIRA_SYNTHETIC_T24_KEY_6e2d";

test("T24 redacts credential assignments, bearer values, URLs, and configured secret values", () => {
  const prior = process.env.NIRA_TEST_SECRET;
  process.env.NIRA_TEST_SECRET = SYNTHETIC_SECRET;
  try {
    const output = redactSecretText(
      `api_key=${SYNTHETIC_SECRET} Authorization: Bearer ${SYNTHETIC_SECRET} ` +
      `https://example.test/?access_token=${SYNTHETIC_SECRET} ` +
      `private_key=${SYNTHETIC_SECRET} ${SYNTHETIC_SECRET}`,
    );
    assert.equal(output.includes(SYNTHETIC_SECRET), false);
    assert.match(output, /\[redacted\]/);
  } finally {
    if (prior === undefined) {
      delete process.env.NIRA_TEST_SECRET;
    } else {
      process.env.NIRA_TEST_SECRET = prior;
    }
  }
});

test("T24 sanitizes synthetic provider responses before evidence metadata is retained", () => {
  const providerResponse = {
    provider: "Synthetic provider",
    doi: "10.9999/nira-t24-secret",
    title: `Synthetic title api_key=${SYNTHETIC_SECRET}`,
    abstract: `Synthetic abstract; token: ${SYNTHETIC_SECRET}`,
    api_key: SYNTHETIC_SECRET,
    originalSource: {
      authorization: `Bearer ${SYNTHETIC_SECRET}`,
      url: `https://example.test/record?api_key=${SYNTHETIC_SECRET}`,
    },
  };
  const normalized = normalizeEvidenceRecord(providerResponse);
  const serialized = JSON.stringify(normalized);

  assert.equal(serialized.includes(SYNTHETIC_SECRET), false);
  assert.equal("api_key" in normalized.originalMetadata[0].metadata, false);
  assert.equal("authorization" in normalized.originalMetadata[0].metadata.originalSource, false);
  assert.ok(serialized.includes("[redacted]"));
});

test("T24 SerpApi adapter never returns synthetic credentials from search results", async () => {
  const prior = process.env.SERPAPI_KEY;
  const secret = "NIRA_SYNTHETIC_T24_SERPAPI_KEY";
  process.env.SERPAPI_KEY = secret;
  try {
    const results = await searchGoogle("synthetic credential fixture", {
      retries: 0,
      fetchImpl: async () => new Response(JSON.stringify({
        organic_results: [{
          title: `Synthetic title api_key=${secret}`,
          link: `https://example.test/?api_key=${secret}`,
          snippet: `Synthetic snippet token=${secret}`,
        }],
      })),
    });
    assert.equal(JSON.stringify(results).includes(secret), false);
    assert.ok(JSON.stringify(results).includes("[redacted]"));
  } finally {
    if (prior === undefined) {
      delete process.env.SERPAPI_KEY;
    } else {
      process.env.SERPAPI_KEY = prior;
    }
  }
});

test("T24 sanitizes arbitrary saved response objects and scientific source text", () => {
  const sanitized = sanitizeUntrustedData({
    credential: SYNTHETIC_SECRET,
    error: `Provider error access_token=${SYNTHETIC_SECRET}`,
  });
  const extraction = extractScientificEvidence({
    synthetic: true,
    text: `Synthetic study: api_key=${SYNTHETIC_SECRET}.`,
    publication: {
      title: "Synthetic security fixture",
      api_key: SYNTHETIC_SECRET,
    },
  });

  assert.equal(JSON.stringify(sanitized).includes(SYNTHETIC_SECRET), false);
  assert.equal(JSON.stringify(extraction.evidenceRecord).includes(SYNTHETIC_SECRET), false);
  assert.equal(extraction.sourceText.includes(SYNTHETIC_SECRET), false);
  assert.equal("api_key" in extraction.evidenceRecord.source, false);
});

test("T24 repository ignore rules exclude environment and private key files", () => {
  const gitignore = readFileSync(
    fileURLToPath(new URL("../../../.gitignore", import.meta.url)),
    "utf8",
  );
  assert.match(gitignore, /^\.env\s*$/m);
  assert.match(gitignore, /^\.env\.\*\s*$/m);
  assert.match(gitignore, /^\*\.pem\s*$/m);
  assert.match(gitignore, /^\*\.key\s*$/m);
  assert.match(gitignore, /^\*\.p12\s*$/m);
  assert.match(gitignore, /^\*\.pfx\s*$/m);
});
