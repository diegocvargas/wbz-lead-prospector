# ADR-0013: CNPJ data is imported by a command, not by the server

**Status:** Accepted
**Date:** 2026-12-25
**Deciders:** Diego (the source is in CLAUDE.md), details proposed here

## Context
Receita Federal publishes the whole CNPJ register every month: about 8 GB of zips, 60 million rows. We want a few hundred companies per selection of activities (CNAE) and cities, plus age and size for the leads we already have.

## Options
- **A. The server downloads and filters.** A Worker has neither the time nor the disk.
- **B. A paid CNPJ API.** Simple, but it costs money per company and is another place where lead data goes.
- **C. A command on your computer** that reads the zips as a stream and writes only the matches to the database.

## Decision
Option C. You create a selection on `/cnpj` and run `pnpm cnpj:import <folder>`. It uses little memory and no temporary files, and can be repeated: the same company is never created twice.

Privacy (LGPD), stricter than the law asks for:
- **Sole traders and MEIs are left out** (legal nature 2135): their registration is the person's own data.
- The partners file is never read.
- An email or phone shared by more than `cnpj.maxSharedContact` companies belongs to an accountant and is dropped, as is one that names an accounting office.
- Every value is stored with source `cnpj` and the month of the files. The opt-out list and the dedupe rules of any other import apply.

Since July 2026 a CNPJ can have letters. Validation, the database check and the importer accept both formats.

## Consequences
- "No website" can't be claimed from this source, so such a lead gets the finding "we did not find a site", which weighs less and is never presented as a fact.
- The data is up to a month old, and the register's emails bounce more than the ones on a site. Watch the bounce rate in Metrics.
