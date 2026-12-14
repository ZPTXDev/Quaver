import { EventEmitter } from 'node:events';
import type { QuaverSong } from '#src/lib/util';
import { describe, expect, it, vi } from 'vitest';
import type { QuaverPlayer } from '../QuaverPlayer';
import { LoopType, QuaverQueue } from '../QuaverQueue';

function makeSong(id: string, length = 180_000): QuaverSong {
    return {
        encoded: `encoded-${id}`,
        info: {
            identifier: id,
            isSeekable: true,
            author: `Artist ${id}`,
            length,
            isStream: false,
            position: 0,
            title: `Track ${id}`,
            uri: `https://example.com/${id}`,
            artworkUrl: null,
            isrc: null,
            sourceName: 'youtube',
        },
        pluginInfo: {},
        userData: { quaverId: id },
        requesterId: 'initial',
        id,
    } as QuaverSong;
}

function createFakePlayer(): {
    player: QuaverPlayer & EventEmitter;
    musicBus: EventEmitter;
    playCalls: QuaverSong[];
    stopCalls: number;
} {
    const musicBus = new EventEmitter();
    const playCalls: QuaverSong[] = [];
    let stopCalls = 0;

    const base = new EventEmitter();
    const fakePlayer: any = Object.assign(base, {
        playing: false,
        track: null as unknown,
        memory: {
            userStopped: true,
            recoveryAttempts: { attempt: 1, encoded: 'x', count: 1 },
            recoveringTrack: {
                token: Symbol('r'),
                attempt: 0,
                encoded: 'encoded-s1',
            },
        },
        client: { music: musicBus },
        isAdTrack: vi.fn((song: QuaverSong): boolean =>
            Boolean((song as unknown as { isAd?: boolean }).isAd),
        ),
        play: vi.fn(async (song: QuaverSong): Promise<void> => {
            playCalls.push(song);
            fakePlayer.playing = true;
            fakePlayer.track = song;
        }),
        stop: vi.fn(async (): Promise<void> => {
            stopCalls++;
            fakePlayer.playing = false;
            fakePlayer.track = null;
        }),
    });

    return {
        player: fakePlayer,
        musicBus,
        get stopCalls(): number {
            return stopCalls;
        },
        playCalls,
    };
}

describe('QuaverQueue', () => {
    it('adds, clears, removes, shuffles, sorts, serializes, and calculates size and duration', () => {
        const { player } = createFakePlayer();
        const queue = new QuaverQueue(player);
        const s1 = makeSong('s1', 10_000);
        const s2 = makeSong('s2', 20_000);
        const s3 = makeSong('s3', 30_000);

        expect(queue.isEmpty).toBe(true);
        expect(queue.size).toBe(0);
        expect(queue.duration).toBe(0);

        expect(queue.add(s1, { requester: { id: 'u-1' } })).toBe(1);
        expect(s1.requesterId).toBe('u-1');
        expect(player.memory.userStopped).toBeUndefined();

        expect(queue.add([s2, s3], { next: true })).toBe(3);
        expect(queue.tracks.map((t) => t.id)).toEqual(['s2', 's3', 's1']);
        expect(queue.size).toBe(3);
        expect(queue.duration).toBe(60_000);

        expect(queue.remove(-1)).toBeNull();
        expect(queue.remove(99)).toBeNull();
        expect(queue.remove(makeSong('missing'))).toBeNull();
        expect(queue.remove(1)?.id).toBe('s3');
        expect(queue.remove(s2)?.id).toBe('s2');
        expect(queue.tracks.map((t) => t.id)).toEqual(['s1']);

        queue.add([s2, s3]);
        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
        queue.shuffle();
        randomSpy.mockRestore();
        expect(queue.size).toBe(3);

        expect(queue.sort().length).toBe(3);
        queue.sort((a, b): number => a.id.localeCompare(b.id));
        expect(queue.tracks.map((t) => t.id)).toEqual(['s1', 's2', 's3']);

        queue.set('custom', 42);
        expect(queue.get<number>('custom')).toBe(42);
        queue.set({ replaced: true });
        expect(queue.get()).toEqual({ replaced: true });

        queue.current = s1;
        queue.channel = { id: 'tc-1' } as any;
        const json = queue.toJSON();
        expect(json.channelId).toBe('tc-1');

        queue.clear();
        expect(queue.isEmpty).toBe(true);
        queue.fromJSON(json);
        expect(queue.current?.id).toBe('s1');
        expect(queue.tracks).toHaveLength(3);
    });

    it('advances tracks cleanly across None, Song (with max), Queue loops, ad tracks, skip, and finish', async () => {
        const ctx = createFakePlayer();
        const queue = new QuaverQueue(ctx.player);
        const s1 = makeSong('s1', 20_000);
        const s2 = makeSong('s2', 20_000);
        const ad = { ...makeSong('ad', 15_000), isAd: true } as unknown as QuaverSong;

        queue.add([s1, s2]);
        expect(await queue.start()).toBe(true);
        expect(queue.current?.id).toBe('s1');

        queue.setLoop(LoopType.Song, 1);
        expect(await queue.next()).toBe(true);
        expect(queue.current?.id).toBe('s1');

        ctx.player.emit('trackStart', s1);
        expect(queue.loop.current).toBe(1);

        expect(await queue.next()).toBe(true);
        expect(queue.loop.type).toBe(LoopType.None);
        expect(queue.current?.id).toBe('s2');

        queue.current = ad;
        queue.last = s2;
        queue.setLoop(LoopType.Queue, -1);
        queue.add([s1, s2]);
        expect(await queue.next()).toBe(true);
        expect(queue.last?.id).toBe('s2');
        expect(queue.previous).toEqual([]);

        expect(await queue.next()).toBe(true);
        expect(queue.previous.map((t) => t.id)).toEqual(['s1']);
        expect(queue.current?.id).toBe('s2');

        expect(await queue.next()).toBe(true);
        expect(queue.previous).toEqual([]);
        expect(queue.current?.id).toBe('s1');

        queue.setLoop(LoopType.None);
        expect(queue.previous).toEqual([]);

        const finished = vi.fn();
        ctx.musicBus.on('queueFinish', finished);
        expect(await queue.skip()).toEqual(s1);
        queue.clear();
        expect(await queue.next()).toBe(false);
        expect(queue.current).toBeNull();
        expect(finished).toHaveBeenCalledWith(queue);
    });

    it('re-emits player events onto the music bus and manages suppressNextTrackStart and superseded stops', async () => {
        const ctx = createFakePlayer();
        const queue = new QuaverQueue(ctx.player);
        const starts: QuaverSong[] = [];
        const ends: Array<{ id: string; reason: string }> = [];
        ctx.musicBus.on('queueTrackStart', (_q, song): void => {
            starts.push(song);
        });
        ctx.musicBus.on('queueTrackEnd', (_q, song, reason): void => {
            ends.push({ id: song.id, reason });
        });

        const s1 = makeSong('s1');
        queue.current = s1;
        const attempt = queue.playbackAttempt;
        ctx.player.memory.recoveringTrack = {
            token: Symbol('r'),
            attempt,
            encoded: s1.encoded,
        };
        queue.suppressNextTrackStart = true;

        ctx.player.emit('trackEnd', s1, 'loadFailed');
        expect(queue.suppressNextTrackStart).toBe(true);
        expect(ends).toEqual([{ id: 's1', reason: 'loadFailed' }]);

        ctx.player.emit('trackStart', s1);
        expect(queue.suppressNextTrackStart).toBe(false);
        expect(ctx.player.memory.recoveringTrack).toBeUndefined();
        expect(starts).toHaveLength(0);

        ctx.player.emit('trackStart', s1);
        expect(starts).toHaveLength(1);

        queue.suppressNextTrackStart = true;
        ctx.player.emit('trackEnd', s1, 'finished');
        expect(queue.suppressNextTrackStart).toBe(false);

        ctx.player.playing = true;
        ctx.player.track = s1;
        ctx.player.stop = vi.fn(async (): Promise<void> => {
            queue.current = makeSong('new-concurrent');
        });
        expect(await queue.next()).toBe(true);
        expect(queue.current?.id).toBe('new-concurrent');
    });
});
