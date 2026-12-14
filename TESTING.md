# Testing Documentation

This document describes Quaver's unit testing setup, architecture, conventions, and runtime compatibility.

## Overview

Quaver uses [Vitest](https://vitest.dev/) (`vitest`, `@vitest/coverage-v8`, `@vitest/ui`) for unit testing. Tests run across both Node.js (via `pnpm`) and Bun (via `bun run`, using Vitest rather than `bun:test`) with zero manual prerequisites.

### Key Benefits

- **Zero-Config Execution**: No manual `settings.json` copy or locale type generation step is required before running tests.
- **Fast Feedback**: Native ESM support and parallel test execution via Vitest.
- **TypeScript First**: Works directly with `#src/*` path aliases and TypeScript sources.
- **Cross-Runtime**: Runs on Node.js (`pnpm`) and Bun (`bun run ...`).
- **Comprehensive Scope**: Covers schemas, core client and handlers, guild features, settings, background services, built-in Lavalink v4 client and cluster failover, music events, and utilities.

## Running Tests

### With pnpm (Node.js)

```bash
# Run tests in watch mode
pnpm test

# Run tests once
pnpm run test:run

# Run tests with interactive UI
pnpm run test:ui

# Run tests with V8 coverage report
pnpm run test:coverage
```

### With Bun

```bash
# Run tests once via Vitest
bun run test:run

# Run tests in watch mode via Vitest
bun run test

# Run tests with V8 coverage report
bun run test:coverage
```

> **Note:** Do not use `bun test` directly, as Quaver's tests rely on Vitest's runner, module mocking (`vi.mock`), and setup hooks rather than Bun's built-in test runner.

## Zero-Config Test Architecture

Quaver's Vitest setup handles project prerequisites automatically so tests work immediately in a clean checkout or CI environment:

1. **Automatic Locale Types (`vitest.config.ts`)**
   - On startup, a lightweight Vitest plugin checks whether `src/lib/locales/types.ts` exists and invokes `scripts/generate-locale-types.js` automatically if it is missing.
   - Path alias `#src` resolves directly to `src/`.
   - V8 coverage is scoped to `src/schemas/**/*.ts`, `src/lib/**/*.ts`, and `src/events/music/**/*.ts` (excluding `__tests__` directories and test files), with `tsdown.config.ts` excluding tests from production `dist/` builds.

2. **Global Test Setup (`vitest.setup.ts`)**
   - Exports `createDefaultTestSettings()`, `testSettings` (validated against the Zod `Settings` schema), `resetTestSettings()`, and `loggerMock`.
   - Mocks `#src/lib/util/settings` and `#src/lib/logger` globally so modules importing configuration or loggers do not require a local `settings.json` or filesystem log directory.
   - Clears mocks and restores default test settings cleanly in `beforeEach` hooks.

## Test Structure & Coverage

Tests live in `__tests__/` directories alongside the source modules they cover:

- **Schemas (`src/schemas/__tests__/`)**
  - `Settings.test.ts` (8 tests): Zod validation, defaults, premium/features/developer flags, and invalid configuration rejection.
- **Utilities (`src/lib/util/__tests__/`)**
  - `settings.test.ts` (6 tests), `constants.test.ts` (10 tests), `version.test.ts` (5 tests), `util.test.ts` (27 tests), and `moduleLoaderUtils.test.ts` (7 tests).
- **Locales, Logger, & State (`src/lib/locales/__tests__/`, `src/lib/logger/__tests__/`, `src/lib/state/__tests__/`)**
  - `locales.test.ts` (5 tests), `logger.test.ts` (2 tests), and `state.test.ts` (4 tests).
- **Builders, Data, Guild, & Interactions (`src/lib/builders/__tests__/`, `src/lib/data/__tests__/`, `src/lib/guild/__tests__/`, `src/lib/interactions/__tests__/`)**
  - `handlers.test.ts` (9 tests), `DataHandler.test.ts` (3 tests), `Guild.test.ts` (7 tests), and `InteractionHandler.test.ts` (5 tests).
- **Settings & Services (`src/lib/settings/__tests__/`, `src/lib/services/__tests__/`)**
  - `Settings.test.ts` (6 tests), `AutoplayService.test.ts` (4 tests), and `PremiumSweepService.test.ts` (3 tests).
- **Core Client & Reply/Update Handlers (`src/lib/__tests__/`)**
  - `ReplyHandler.test.ts` (4 tests), `UpdateHandler.test.ts` (3 tests), and `QuaverClient.test.ts` (3 tests).
- **Built-in Lavalink v4 Client (`src/lib/music/lavalink/__tests__/`)**
  - `TypedEventEmitter.test.ts` (2 tests), `validators.test.ts` (4 tests), `LavalinkRest.test.ts` (3 tests), `LavalinkWSClient.test.ts` (3 tests), `PlayerVoiceAndEffects.test.ts` (2 tests), and `LavalinkNodeAndPlayer.test.ts` (3 tests).
- **Music Cluster & Player Management (`src/lib/music/__tests__/`)**
  - `Penalties.test.ts` (3 tests), `RegionAffinity.test.ts` (2 tests), `ConnectionHealthMonitor.test.ts` (2 tests), `PlayerStateManager.test.ts` (3 tests), `QuaverQueue.test.ts` (3 tests), `QuaverPlayer.test.ts` (5 tests), and `QuaverCluster.test.ts` (4 tests).
- **Music Events (`src/events/music/__tests__/`)**
  - `musicEvents.test.ts` (8 tests): `ready`, `error`, `connected`, `disconnected`, `trackStart`, `trackEnd`, `trackException`, `trackStuck`, and `queueFinish`.

### Current Coverage Summary

Across **33 test files (168 tests)**:

- **Statements**: 91.26%
- **Branches**: 79.44%
- **Functions**: 95.11%
- **Lines**: 92.22%

## Writing New Tests

### Directory & Naming Conventions

Place tests in a `__tests__/` subdirectory next to the module under test using the `.test.ts` suffix:

```text
src/lib/mymodule/
├── MyModule.ts
└── __tests__/
    └── MyModule.test.ts
```

### Best Practices

1. **Use `#src/*` imports**: Match application imports so path resolution stays consistent.
2. **Isolate external state**: Use `vi.mock(...)`, fake timers (`vi.useFakeTimers()`), and `resetTestSettings()` rather than touching the filesystem, network, or real Discord/Lavalink sockets.
3. **Follow ESLint rules**: Test files allow `vitest` globals or explicit imports and flexible helper typing, while still enforcing single quotes, `import type` (`@typescript-eslint/consistent-type-imports`), and clean async/callback patterns.
4. **Verify build & lint exclusions**: Never import test helpers from runtime production code; production builds via `tsdown` exclude all test files.

## Verification Checklist

Before committing test or source changes, run:

```bash
pnpm run test:coverage
pnpm run lint
pnpm run build
```

If Bun is installed, also verify Bun execution and build compatibility:

```bash
bun run test:run
bun run build
```
