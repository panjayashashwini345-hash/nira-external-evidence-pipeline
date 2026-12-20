# NIRA External Evidence Intelligence Pipeline

An independent local prototype of an External Evidence Intelligence Pipeline designed to discover, normalize, verify, and assess scientific publications from multiple research sources.

The project explores a unified approach to scientific evidence discovery by integrating research APIs, cross-provider metadata verification, duplicate detection, publication integrity checks, and evidence metadata assessment.

> **Project status:** Local prototype — under development and validation.  
> This is an independent R&D implementation and is not integrated into the production NIRA system.

## Overview

Scientific publications are distributed across multiple databases and research platforms. Retrieving, comparing, and validating publication information across these sources can be challenging.

This prototype aims to provide a modular pipeline that collects publication records, standardizes metadata, identifies matching publications, detects publication integrity notices, and produces transparent evidence metadata assessments.

## Integrated Research Sources

| Provider | Purpose |
|---|---|
| SerpApi | Public web-based research discovery |
| PubMed | Biomedical and scientific publication discovery |
| Europe PMC | Biomedical publication search and metadata |
| Crossref | DOI and publication metadata |
| Indian Dermatology Sources | Discovery of publications from selected Indian dermatology journals |

## Core Features

### 1. Multi-Source Evidence Discovery
Search across multiple research providers and collect publication records.

### 2. Unified Evidence Data Normalization
Convert provider-specific publication metadata into a consistent evidence record while preserving original source information.

### 3. DOI and Publication Cross-Verification
Compare DOI, PMID, PMCID, titles, authors, journal information, and publication dates across providers.

### 4. Duplicate Publication Detection
Identify exact, probable, and possible duplicate publication records while preserving original records.

### 5. Publication Integrity Checks
Identify available metadata relating to:
- Retractions
- Correction notices
- Corrected publications
- Expressions of concern
- Updated or republished articles

### 6. Evidence Metadata Assessment
Assess metadata completeness, source information, and available study characteristics with transparent explanations.

### 7. Provider Failure and Fallback Handling
Handle provider failures, timeouts, rate limits, and partial responses without discarding successful results from other providers.

### 8. Automated Validation
Includes synthetic offline fixtures, automated tests, and live API integration checks.

## Technology Stack

- JavaScript
- Node.js
- Express.js
- REST APIs
- PubMed E-utilities
- Europe PMC REST API
- Crossref REST API
- SerpApi
- fast-xml-parser
- Node.js test runner

## Project Structure

```text
SERP API/
│
├── nira-search-engine/
│   └── Backend/
│       ├── providers/
│       │   ├── serpapiProvider.js
│       │   ├── pubmedProvider.js
│       │   ├── europePmcProvider.js
│       │   ├── crossrefProvider.js
│       │   └── indianDermatologyProvider.js
│       │
│       ├── routes/
│       │   ├── search.js
│       │   └── searchRoutes.js
│       │
│       ├── services/
│       │   ├── searchService.js
│       │   ├── unifiedEvidenceService.js
│       │   ├── evidenceNormalizationService.js
│       │   ├── publicationVerificationService.js
│       │   ├── duplicateDetectionService.js
│       │   ├── publicationIntegrityService.js
│       │   ├── evidenceAssessmentService.js
│       │   └── providerOrchestrationService.js
│       │
│       └── test-data/
│           └── offline/
│               ├── pubmed.json
│               ├── europepmc.json
│               ├── crossref.json
│               ├── indian-dermatology.json
│               └── serpapi.json
│
├── package.json
├── package-lock.json
└── .gitignore
```

## Getting Started

### Prerequisites

- Node.js
- npm
- Git
- SerpApi API key for SerpApi-based discovery

### Installation

Clone the repository:

```bash
git clone https://github.com/panjayashashwini345-hash/nira-external-evidence-pipeline.git
```

Navigate into the project:

```bash
cd nira-external-evidence-pipeline
```

Install dependencies:

```bash
npm install
```

### Environment Configuration

Create a `.env` file in the project root:

```env
SERPAPI_KEY=your_serpapi_api_key
PORT=5000
```

Never commit `.env` or expose API credentials.

### Start the Backend

```bash
npm run dev
```

The local server runs at:

`http://localhost:5000`

## API Examples

### PubMed Publication Details

```http
GET /api/search/pubmed/details?ids=43212212
```

### Indian Dermatology Research Discovery

```http
GET /api/search/indian-dermatology?q=skin%20barrier&limit=5
```

### Publication Verification

```http
GET /api/search/publication/verify?pmid=43212212
```

These are example routes from the current implementation. Refer to the route definitions for the complete and latest API contract.

## Testing

Run the complete automated test suite:

```bash
npm test
```

Run offline validation:

```bash
npm run test:offline
```

Run live API validation:

```bash
npm run test:live
```

Offline tests use synthetic fixtures and mocked external requests. Live tests depend on external API availability, network access, and applicable credentials.

## Current Validation Status

Based on the implementation and test reports collected during development:

- Multi-provider integrations implemented.
- Unified evidence normalization implemented.
- Cross-provider publication verification implemented.
- Duplicate detection implemented.
- Publication integrity checks implemented.
- Evidence metadata assessment implemented.
- Provider failure and fallback handling implemented.
- Offline validation suite implemented.
- Live API validation suite implemented.

Official NIRA acceptance testing against the original validation package is still pending.

## Important Limitations

- This is a local prototype, not a production deployment.
- Synthetic fixtures do not replace official NIRA validation datasets.
- Metadata agreement does not establish scientific validity.
- Evidence metadata assessment does not replace expert scientific or clinical review.
- Retraction and correction detection depends on information available from the queried sources.
- The official NIRA validation ZIP, provider contracts, C01–C08 contexts, and 24 blocking test cases are still required to establish compliance with the assigned acceptance criteria.

## Development Scope

The current implementation is intended for independent research and development, testing, and technical review.

Production integration should take place only after founder review and approval.

---

**Project:** NIRA External Evidence Intelligence Pipeline  
**Repository:** [GitHub Repository](https://github.com/panjayashashwini345-hash/nira-external-evidence-pipeline)  
**Status:** Local prototype — official validation pending.
