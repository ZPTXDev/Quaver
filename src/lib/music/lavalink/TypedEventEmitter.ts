import { EventEmitter } from 'node:events';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventListener = (...args: any[]) => any;

export type EventArgs<T> = T extends (...args: infer A) => unknown ? A : never[];

export class TypedEventEmitter<TEvents extends object> {
    private readonly emitter: EventEmitter = new EventEmitter();

    on<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.on(event, listener);
        return this;
    }

    once<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.once(event, listener);
        return this;
    }

    off<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.off(event, listener);
        return this;
    }

    addListener<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.addListener(event, listener);
        return this;
    }

    removeListener<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.removeListener(event, listener);
        return this;
    }

    prependListener<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.prependListener(event, listener);
        return this;
    }

    prependOnceListener<K extends keyof TEvents & string>(
        event: K,
        listener: Extract<TEvents[K], EventListener>,
    ): this {
        this.emitter.prependOnceListener(event, listener);
        return this;
    }

    emit<K extends keyof TEvents & string>(
        event: K,
        ...args: EventArgs<TEvents[K]>
    ): boolean {
        return this.emitter.emit(event, ...args);
    }

    removeAllListeners<K extends keyof TEvents & string>(event?: K): this {
        if (event === undefined) {
            this.emitter.removeAllListeners();
        } else {
            this.emitter.removeAllListeners(event);
        }
        return this;
    }

    listenerCount<K extends keyof TEvents & string>(event: K): number {
        return this.emitter.listenerCount(event);
    }

    setMaxListeners(max: number): this {
        this.emitter.setMaxListeners(max);
        return this;
    }

    getMaxListeners(): number {
        return this.emitter.getMaxListeners();
    }

    eventNames(): (string | symbol)[] {
        return this.emitter.eventNames();
    }
}
