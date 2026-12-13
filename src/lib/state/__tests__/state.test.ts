import { afterEach, describe, expect, it } from 'vitest';
import {
    confirmationTimeout,
    searchState,
    setUpdateHandler,
    startup,
    updateHandler,
} from '../index';

describe('State Management', () => {
    afterEach(() => {
        for (const key of Object.keys(searchState)) {
            clearTimeout(searchState[key].timeout);
            delete searchState[key];
        }
        for (const key of Object.keys(confirmationTimeout)) {
            clearTimeout(confirmationTimeout[key]);
            delete confirmationTimeout[key];
        }
        startup.started = false;
        startup.startTime = 0;
        delete startup.sweepService;
        setUpdateHandler(null as any);
    });

    it('manages searchState entries and cleanup', () => {
        expect(typeof searchState).toBe('object');
        searchState['123'] = {
            pages: [[], []],
            timeout: setTimeout(() => undefined, 1000),
            selected: ['u1'],
        };
        expect(searchState['123'].pages).toHaveLength(2);
        expect(searchState['123'].selected).toEqual(['u1']);
    });

    it('manages confirmationTimeout entries and cleanup', () => {
        expect(typeof confirmationTimeout).toBe('object');
        const t = setTimeout(() => undefined, 1000);
        confirmationTimeout['456'] = t;
        expect(confirmationTimeout['456']).toBe(t);
    });

    it('manages startup state flags', () => {
        expect(startup.started).toBe(false);
        expect(startup.startTime).toBe(0);
        startup.started = true;
        startup.startTime = 123456;
        expect(startup.started).toBe(true);
        expect(startup.startTime).toBe(123456);
    });

    it('updates live updateHandler binding via setUpdateHandler', () => {
        expect(updateHandler).toBeNull();
        const mockHandler: any = { restartInProgress: false };
        setUpdateHandler(mockHandler);
        expect(updateHandler).toBe(mockHandler);
    });
});
