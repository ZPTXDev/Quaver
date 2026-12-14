import type { QuaverClient } from '#src/lib';
import type { QuaverSong } from '#src/lib/util';
import {
    LavalinkNode,
    type NodeEvents,
    type NodeOptions,
    type TrackEndReason,
} from './lavalink';
import { QuaverPlayerManager } from './QuaverPlayerManager';
import type { QuaverQueue } from './QuaverQueue';

export interface QuaverNodeEvents extends NodeEvents {
    queueTrackStart: (queue: QuaverQueue, track: QuaverSong) => void;
    queueTrackEnd: (
        queue: QuaverQueue,
        track: QuaverSong,
        reason: TrackEndReason,
    ) => void;
    queueFinish: (queue: QuaverQueue) => void;
}

export class QuaverNode extends LavalinkNode<QuaverNodeEvents> {
    readonly client: QuaverClient;
    declare readonly players: QuaverPlayerManager<this>;

    constructor(options: NodeOptions, client: QuaverClient) {
        super(options);
        this.client = client;
    }

    protected override createPlayerManager(): QuaverPlayerManager<this> {
        return new QuaverPlayerManager(this);
    }
}
