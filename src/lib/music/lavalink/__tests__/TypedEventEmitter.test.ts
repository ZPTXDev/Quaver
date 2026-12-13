import { describe, expect, it, vi } from 'vitest';
import { TypedEventEmitter } from '../TypedEventEmitter';

type TestEvents = {
    ping: (value: number, label: string) => void;
    done: () => void;
};

describe('TypedEventEmitter', () => {
    it('supports on, once, off, addListener, removeListener, and chaining', () => {
        const emitter = new TypedEventEmitter<TestEvents>();
        const calls: string[] = [];

        const pingListener = vi.fn((value: number, label: string): void => {
            calls.push(`on:${value}:${label}`);
        });
        const onceListener = vi.fn((value: number, label: string): void => {
            calls.push(`once:${value}:${label}`);
        });

        expect(emitter.on('ping', pingListener)).toBe(emitter);
        expect(emitter.once('ping', onceListener)).toBe(emitter);
        expect(emitter.listenerCount('ping')).toBe(2);
        expect(emitter.eventNames()).toEqual(['ping']);

        expect(emitter.emit('ping', 1, 'first')).toBe(true);
        expect(emitter.emit('ping', 2, 'second')).toBe(true);
        expect(calls).toEqual(['on:1:first', 'once:1:first', 'on:2:second']);
        expect(emitter.listenerCount('ping')).toBe(1);

        expect(emitter.off('ping', pingListener)).toBe(emitter);
        expect(emitter.listenerCount('ping')).toBe(0);
        expect(emitter.emit('ping', 3, 'none')).toBe(false);

        const doneListener = vi.fn();
        emitter.addListener('done', doneListener);
        expect(emitter.emit('done')).toBe(true);
        emitter.removeListener('done', doneListener);
        expect(emitter.emit('done')).toBe(false);
        expect(doneListener).toHaveBeenCalledTimes(1);
    });

    it('supports prependListener, prependOnceListener, max listeners, and removeAllListeners', () => {
        const emitter = new TypedEventEmitter<TestEvents>();
        const order: string[] = [];

        emitter.on('ping', (): void => {
            order.push('regular');
        });
        emitter.prependListener('ping', (): void => {
            order.push('prepend');
        });
        emitter.prependOnceListener('ping', (): void => {
            order.push('prependOnce');
        });

        emitter.emit('ping', 10, 'order');
        emitter.emit('ping', 11, 'second');
        expect(order).toEqual([
            'prependOnce',
            'prepend',
            'regular',
            'prepend',
            'regular',
        ]);

        expect(emitter.setMaxListeners(25)).toBe(emitter);
        expect(emitter.getMaxListeners()).toBe(25);

        emitter.on('done', vi.fn());
        expect(emitter.removeAllListeners('ping')).toBe(emitter);
        expect(emitter.listenerCount('ping')).toBe(0);
        expect(emitter.listenerCount('done')).toBe(1);

        expect(emitter.removeAllListeners()).toBe(emitter);
        expect(emitter.eventNames()).toEqual([]);
    });
});
