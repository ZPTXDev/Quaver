import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const rootDir = import.meta.dirname;
const localeTypesPath = resolve(rootDir, 'src/lib/locales/types.ts');
if (!existsSync(localeTypesPath)) {
    execFileSync(process.execPath, [
        resolve(rootDir, 'scripts/generate-locale-types.js'),
    ]);
}

export default defineConfig({
    test: {
        globals: true,
        environment: 'node',
        setupFiles: ['./vitest.setup.ts'],
        testTimeout: 15000,
        include: ['src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'],
        exclude: ['**/node_modules/**', '**/dist/**'],
        coverage: {
            provider: 'v8',
            reporter: ['text', 'json', 'html'],
            include: [
                'src/schemas/**/*.ts',
                'src/lib/**/*.ts',
                'src/events/music/**/*.ts',
            ],
            exclude: [
                '**/node_modules/**',
                '**/dist/**',
                '**/coverage/**',
                '**/*.config.{js,mjs,ts}',
                '**/scripts/**',
                '**/__tests__/**',
                '**/*.test.ts',
                '**/*.spec.ts',
                'vitest.setup.ts',
                // Generated file
                '**/locales/types.ts',
            ],
        },
    },
    resolve: {
        alias: {
            '#src': resolve(rootDir, './src'),
        },
    },
});
