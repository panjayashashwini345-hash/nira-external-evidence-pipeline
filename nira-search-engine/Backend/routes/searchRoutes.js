
import express from "express";
import { searchWeb } from "../services/searchService.js";

import {
  searchPubMed,
  fetchPubMedDetails
} from "../providers/pubmedProvider.js";
import {
  searchEuropePmc,
  fetchEuropePmcDetails
} from "../providers/europePmcProvider.js";
import {
  searchCrossref,
  fetchCrossrefDetails
} from "../providers/crossrefProvider.js";
import { searchIndianDermatology } from "../providers/indianDermatologyProvider.js";
import {
  searchUnifiedEvidence,
  fetchUnifiedEvidenceByIdentifiers
} from "../services/unifiedEvidenceService.js";
import {
  deduplicateEvidenceRecords,
  normalizeEvidenceRecords,
} from "../services/evidenceNormalizationService.js";
import { verifyPublication } from "../services/publicationVerificationService.js";
import { detectDuplicatePublications } from "../services/duplicateDetectionService.js";
import { checkPublicationIntegrity } from "../services/publicationIntegrityService.js";
import { assessEvidence } from "../services/evidenceAssessmentService.js";
import { searchEvidenceWithFallback } from "../services/providerOrchestrationService.js";

const router = express.Router();

// 1. Google / SerpApi Search
router.get("/", async (req, res) => {
  try {
    const query = req.query.q;

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Search query is required"
      });
    }

    const results = await searchWeb(query);

    res.json({
      success: true,
      provider: "SerpApi",
      query,
      totalResults: results.length,
      results
    });

  } catch (error) {
    console.error("Search error:", error.message);

    res.status(500).json({
      success: false,
      message: "Search failed",
      error: error.message
    });
  }
});

// 2. PubMed Search (ESearch)
router.get("/pubmed", async (req, res) => {
  try {
    const query = req.query.q;

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "PubMed search query is required"
      });
    }

    const results = await searchPubMed(query, 10);

    res.json({
      success: true,
      ...results
    });

  } catch (error) {
    console.error("PubMed search error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "PubMed search failed",
      error: error.message
    });
  }
});

// 3. PubMed Publication Details (EFetch)
router.get("/pubmed/details", async (req, res) => {
  try {
    const ids = req.query.ids;

    if (ids === undefined) {
      return res.status(400).json({
        success: false,
        message: "PubMed publication IDs are required"
      });
    }

    const idValues = Array.isArray(ids) ? ids : [ids];
    if (!idValues.every((id) => typeof id === "string")) {
      return res.status(400).json({
        success: false,
        message: "Provide PubMed IDs as a comma-separated list or repeated ids parameters"
      });
    }

    const publicationIds = idValues.flatMap((id) => id.split(",").map((value) => value.trim()));

    const results = await fetchPubMedDetails(publicationIds);

    res.json({
      success: true,
      ...results
    });

  } catch (error) {
    console.error("PubMed EFetch error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to fetch PubMed publication details",
      error: error.message
    });
  }
});

// 4. Europe PMC Search
router.get("/europepmc", async (req, res) => {
  try {
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchEuropePmc(req.query.q, limit);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Europe PMC search error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Europe PMC search failed",
      error: error.message
    });
  }
});

// 5. Europe PMC Publication Details
router.get("/europepmc/details", async (req, res) => {
  try {
    const identifiers = [];
    for (const type of ["pmid", "pmcid", "doi"]) {
      const rawValues = req.query[type];
      if (rawValues === undefined) {
        continue;
      }

      const values = Array.isArray(rawValues) ? rawValues : [rawValues];
      if (!values.every((value) => typeof value === "string")) {
        return res.status(400).json({
          success: false,
          message: "Provide PMID, PMCID, or DOI values as strings"
        });
      }

      identifiers.push(
        ...values.flatMap((value) =>
          value.split(",").map((item) => ({ type, value: item.trim() }))
        )
      );
    }

    const results = await fetchEuropePmcDetails(identifiers);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Europe PMC details error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to fetch Europe PMC publication details",
      error: error.message
    });
  }
});

// 6. Crossref Search
router.get("/crossref", async (req, res) => {
  try {
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchCrossref(req.query.q, limit);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Crossref search error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Crossref search failed",
      error: error.message
    });
  }
});

// 7. Crossref Publication Details
router.get("/crossref/details", async (req, res) => {
  try {
    const rawDois = req.query.doi;
    const dois = rawDois === undefined
      ? []
      : Array.isArray(rawDois)
        ? rawDois
        : [rawDois];

    if (!dois.every((doi) => typeof doi === "string")) {
      return res.status(400).json({
        success: false,
        message: "Provide DOI values as strings"
      });
    }

    const results = await fetchCrossrefDetails(dois);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Crossref details error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unable to fetch Crossref publication details",
      error: error.message
    });
  }
});

// 8. Indian Dermatology Research Source Discovery
router.get("/indian-dermatology", async (req, res) => {
  try {
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchIndianDermatology(req.query.q, limit);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Indian dermatology discovery error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Indian dermatology publication discovery failed",
      error: error.message,
      sourceErrors: error.sourceErrors
    });
  }
});

// 9. Unified Normalized Evidence Search and Identifier Lookup
router.get("/evidence", async (req, res) => {
  try {
    const rawIdentifiers = [];
    for (const type of ["pmid", "pmcid", "doi"]) {
      const rawValues = req.query[type];
      if (rawValues === undefined) {
        continue;
      }

      const values = Array.isArray(rawValues) ? rawValues : [rawValues];
      if (!values.every((value) => typeof value === "string")) {
        return res.status(400).json({
          success: false,
          message: "PMID, PMCID, and DOI values must be strings"
        });
      }

      rawIdentifiers.push(
        ...values.flatMap((value) => {
          const parts = type === "doi" ? [value] : value.split(",");
          return parts.map((item) => ({ type, value: item.trim() }));
        })
      );
    }

    if (rawIdentifiers.length > 0) {
      if (req.query.q !== undefined || req.query.providers !== undefined) {
        return res.status(400).json({
          success: false,
          message: "Use either q or publication identifiers; provider selection applies to searches"
        });
      }

      const results = await fetchUnifiedEvidenceByIdentifiers(rawIdentifiers);
      return res.json({
        success: true,
        ...results
      });
    }

    if (req.query.providers !== undefined && typeof req.query.providers !== "string") {
      return res.status(400).json({
        success: false,
        message: "providers must be a comma-separated string"
      });
    }

    const providerKeys = req.query.providers === undefined
      ? undefined
      : req.query.providers.split(",").map((provider) => provider.trim());
    const limit = req.query.limit === undefined ? 10 : Number(req.query.limit);
    const results = await searchUnifiedEvidence(req.query.q, limit, providerKeys);

    res.json({
      success: true,
      ...results
    });
  } catch (error) {
    console.error("Unified evidence error:", error.message);

    res.status(error.statusCode || 500).json({
      success: false,
      message: "Unified evidence request failed",
      error: error.message,
      sourceErrors: error.sourceErrors || []
    });
  }
});

// GET /api/search/evidence/resilient?q=skin%20barrier&providers=pubmed,crossref
router.get("/evidence/resilient", async (req, res) => {
  const integerOptions = {};
  for (const name of ["limit", "timeoutMs", "retries", "retryDelayMs"]) {
    const rawValue = req.query[name];
    if (rawValue === undefined) {
      continue;
    }
    if (typeof rawValue !== "string" || !/^\d+$/.test(rawValue)) {
      return res.status(400).json({
        success: false,
        message: `${name} must be a non-negative integer`,
      });
    }
    integerOptions[name] = Number(rawValue);
  }

  if (req.query.providers !== undefined && typeof req.query.providers !== "string") {
    return res.status(400).json({
      success: false,
      message: "providers must be a comma-separated string",
    });
  }

  try {
    const providers = req.query.providers === undefined
      ? undefined
      : req.query.providers.split(",").map((provider) => provider.trim());
    const result = await searchEvidenceWithFallback(req.query.q, {
      ...integerOptions,
      providers,
    });
    return res.status(result.success ? 200 : 502).json(result);
  } catch (error) {
    const statusCode = error.statusCode || 500;
    return res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Resilient evidence search failed.",
    });
  }
});

// GET /api/search/publication/verify?doi=...&pmid=...&pmcid=...
// Supply at least one identifier; any supplied identifiers must describe the same publication.
router.get("/publication/verify", async (req, res) => {
  try {
    const identifiers = {};
    for (const field of ["doi", "pmid", "pmcid"]) {
      const value = req.query[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string") {
        return res.status(400).json({
          success: false,
          message: `Provide a single ${field.toUpperCase()} value`
        });
      }
      identifiers[field] = value;
    }

    const result = await verifyPublication(identifiers);
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Publication verification request failed."
    });
  }
});

// POST /api/search/evidence/duplicates with a record, a record array, or { records: [...] }.
router.post("/evidence/duplicates", async (req, res) => {
  try {
    const records = isRecordBody(req.body) && req.body.records !== undefined
      ? req.body.records
      : req.body;
    const result = detectDuplicatePublications(records);
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Duplicate publication detection failed."
    });
  }
});

// GET /api/search/publication/integrity?doi=...&pmid=...&pmcid=...
router.get("/publication/integrity", async (req, res) => {
  try {
    const identifiers = {};
    for (const field of ["doi", "pmid", "pmcid"]) {
      const value = req.query[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string") {
        return res.status(400).json({
          success: false,
          message: `Provide a single ${field.toUpperCase()} value`
        });
      }
      identifiers[field] = value;
    }

    const result = await checkPublicationIntegrity(identifiers);
    res.json({
      success: true,
      ...result
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Publication integrity check failed."
    });
  }
});

// GET /api/search/evidence/assessment?doi=...&pmid=...&pmcid=...
router.get("/evidence/assessment", async (req, res) => {
  try {
    const identifiers = {};
    for (const field of ["doi", "pmid", "pmcid"]) {
      const value = req.query[field];
      if (value === undefined) {
        continue;
      }
      if (typeof value !== "string") {
        return res.status(400).json({
          success: false,
          message: `Provide a single ${field.toUpperCase()} value`
        });
      }
      identifiers[field] = value;
    }

    const integrityResult = await checkPublicationIntegrity(identifiers);
    const sourceRecords = integrityResult.providerResults.flatMap((provider) =>
      provider.publicationRecords
    );
    const records = sourceRecords.length
      ? deduplicateEvidenceRecords(sourceRecords)
      : normalizeEvidenceRecords([identifiers]);
    const assessment = assessEvidence(records, {
      integrityResults: integrityResult,
      providerFailures: integrityResult.providerFailures,
    });

    res.json({
      success: true,
      ...assessment,
      publicationIntegrity: integrityResult,
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Evidence assessment failed."
    });
  }
});

// POST /api/search/evidence/assessment with a record, record array, or { records: [...] }.
router.post("/evidence/assessment", (req, res) => {
  try {
    const records = isRecordBody(req.body) && req.body.records !== undefined
      ? req.body.records
      : req.body;
    const assessment = assessEvidence(records);
    res.json({
      success: true,
      ...assessment,
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    res.status(statusCode).json({
      success: false,
      message: statusCode === 400
        ? error.message
        : "Evidence assessment failed."
    });
  }
});

function isRecordBody(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export default router;
