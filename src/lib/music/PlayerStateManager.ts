import { logger } from '#src/lib/logger';
import { getSecondaryInstanceFileSuffix } from '#src/lib/multiInstance/filename';
import type { PlayerStatesRecord } from '#src/lib/music/types';
import { settings } from '#src/lib/util';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';

export class PlayerStateManager {
    private readonly filePath: string;

    constructor(filePath?: string) {
        if (filePath) {
            this.filePath = filePath;
        } else {
            const suffix = getSecondaryInstanceFileSuffix();
            this.filePath = suffix ? `states-${suffix}.json` : 'states.json';
        }
    }

    async read(): Promise<PlayerStatesRecord> {
        try {
            const raw = await readFile(this.filePath, 'utf8');
            return JSON.parse(raw);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.error(error);
            }
            return {};
        }
    }

    async save(states: PlayerStatesRecord): Promise<void> {
        const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
        try {
            await writeFile(tmpPath, JSON.stringify(states, null, 4));
            await rename(tmpPath, this.filePath);
        } catch (error) {
            await unlink(tmpPath).catch((): void => undefined);
            logger.error(error);
            throw error;
        }
    }

    async delete(): Promise<void> {
        try {
            await unlink(this.filePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                logger.error(error);
            }
        }
    }

    shouldRestore(states: PlayerStatesRecord): boolean {
        if (
            states.savedAt &&
            Date.now() - states.savedAt >
                (settings.sessionRecovery.maxAge ?? 86400) * 1000
        ) {
            logger.warn(
                'Saved player states are too old and will not be restored.',
            );
            return false;
        }

        if (
            states.attempts &&
            states.attempts >= (settings.sessionRecovery.maxAttempts ?? 1)
        ) {
            logger.warn('Maximum session recovery attempts reached.');
            return false;
        }

        return true;
    }
}
