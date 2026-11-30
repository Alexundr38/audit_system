# PostgreSQL Audit Kit

A toolkit for setting up comprehensive audit logging in PostgreSQL databases using triggers.

## Features

- ✅ Trigger-based change tracking for INSERT, UPDATE, DELETE
- ✅ Hierarchical table grouping (clusters)
- ✅ Field-level filtering (include/exclude)
- ✅ Composite primary key support
- ✅ Aggregated audit log with transaction batching
- ✅ Idempotent setup (safe to run multiple times)

## Installation

```bash
npm install postgres-audit-kit
# or
yarn add postgres-audit-kit