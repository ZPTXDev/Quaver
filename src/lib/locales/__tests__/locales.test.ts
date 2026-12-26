import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { Collection } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    checkLocaleCompletion,
    getLocaleString,
    Language,
    locales,
    setLocales,
} from '../index';

describe('locales module', () => {
    let originalLocales: Collection<unknown, unknown>;

    beforeEach(() => {
        originalLocales = locales;
        const testLocales = new Collection<string, unknown>();
        testLocales.set('en', {
            GREETINGS: {
                HELLO: 'Hello',
                WELCOME: 'Welcome, %1!',
                GOODBYE: 'Goodbye, %1 and %2!',
            },
            MISC: {
                SIMPLE: 'Simple string',
            },
        });
        testLocales.set('fil', {
            GREETINGS: {
                HELLO: 'Kamusta',
                WELCOME: 'Maligayang pagdating, %1!',
            },
            MISC: {
                SIMPLE: 'Simpleng string',
            },
        });
        testLocales.set('ceb', {
            GREETINGS: {
                HELLO: 'Kumusta',
                WELCOME: 'Maayong pag-abot, %1!',
                GOODBYE: 'Babay, %1 ug %2!',
            },
            MISC: {
                SIMPLE: 'Yano nga pulong',
            },
        });
        setLocales(testLocales);
    });

    afterEach(() => {
        setLocales(originalLocales as Collection<string, unknown>);
    });

    it('exposes expected Language enum mappings', () => {
        expect(Language.ceb).toBe('Cebuano');
        expect(Language.en).toBe('English');
        expect(Language.fil).toBe('Filipino');
    });

    it('resolves simple and nested keys, falls back to English, and handles missing locales/keys', () => {
        expect(getLocaleString('en', 'MISC.SIMPLE' as any)).toBe(
            'Simple string',
        );
        expect(getLocaleString('en', 'GREETINGS.HELLO' as any)).toBe('Hello');
        expect(getLocaleString('fr', 'MISC.SIMPLE' as any)).toBe(
            'LOCALE_MISSING',
        );
        expect(getLocaleString('fil', 'GREETINGS.GOODBYE' as any)).toBe(
            'Goodbye, %1 and %2!',
        );
        expect(getLocaleString('en', 'NONEXISTENT.KEY' as any)).toBe(
            'NONEXISTENT.KEY',
        );
    });

    it('interpolates positional variables, escapes markdown, and preserves out-of-range placeholders', () => {
        expect(
            getLocaleString('en', 'GREETINGS.WELCOME' as any, '*Alice*'),
        ).toBe('Welcome, \\*Alice\\*!');
        expect(
            getLocaleString('en', 'GREETINGS.GOODBYE' as any, 'Alice', 'Bob'),
        ).toBe('Goodbye, Alice and Bob!');
        expect(
            getLocaleString(
                'en',
                'GREETINGS.WELCOME' as any,
                '[*NSYNC - It\'s Gonna Be Me](https://www.deezer.com/track/632488)',
            ),
        ).toBe(
            'Welcome, [*NSYNC - It\'s Gonna Be Me](https://www.deezer.com/track/632488)!',
        );
        expect(
            getLocaleString(
                'en',
                'GREETINGS.GOODBYE' as any,
                '*Alice*',
                '[*NSYNC](https://www.deezer.com/track/632488)',
            ),
        ).toBe(
            'Goodbye, \\*Alice\\* and [*NSYNC](https://www.deezer.com/track/632488)!',
        );

        const edge = new Collection<string, unknown>();
        edge.set('en', { MSG: 'Keep %0 %2 and %9; use %1' });
        setLocales(edge);
        expect(getLocaleString('en', 'MSG' as any, 'ONE')).toBe(
            'Keep %0 %2 and %9; use ONE',
        );
    });

    it('computes locale completion accurately', () => {
        expect(checkLocaleCompletion('missing')).toBe('LOCALE_MISSING');
        expect(checkLocaleCompletion('en')).toEqual({
            completion: 100,
            missing: [],
        });
        expect(checkLocaleCompletion('ceb')).toEqual({
            completion: 100,
            missing: [],
        });
        expect(checkLocaleCompletion('fil')).toEqual({
            completion: 75,
            missing: ['GREETINGS.GOODBYE'],
        });
    });

    it('loads real repository English locale files cleanly with 100% completion', async () => {
        const enDir = resolve(import.meta.dirname, '../../../../locales/en');
        const files = readdirSync(enDir).filter((f) => f.endsWith('.js'));
        const enStrings: Record<string, unknown> = {};
        for (const file of files) {
            const category = file.replace(/\.js$/, '').toUpperCase();
            const mod = await import(resolve(enDir, file));
            enStrings[category] = mod.default;
        }
        const realCollection = new Collection<string, unknown>();
        realCollection.set('en', enStrings);
        setLocales(realCollection);

        expect(checkLocaleCompletion('en')).toEqual({
            completion: 100,
            missing: [],
        });
        expect(getLocaleString('en', 'MUSIC.NODE_MIGRATION')).toContain(
            'switched your session to another server',
        );
    });
});
