import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const readProjectFile = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('subtitle playback remains disabled', () => {
    it('keeps both media subtitle selectors hard-disabled', () => {
        const mediaPage = readProjectFile('web/src/routes/media.tsx');
        const currentSelect = mediaPage.match(/<Select\b(?=[^>]*id="current-subtitles")[^>]*>/s)?.[0] ?? '';
        const itemSelect = mediaPage.match(/<Select\b(?=[^>]*id="item-subtitles")[^>]*>/s)?.[0] ?? '';

        expect(currentSelect).toMatch(/\sdisabled(?:\s|$)/);
        expect(itemSelect).toMatch(/\sdisabled(?:\s|$)/);
        expect(mediaPage).toContain('hint="Temporarily unavailable while subtitle playback is being fixed."');
    });

    it('does not expose a setting that can enable subtitle playback', () => {
        const files = [
            'src/modules/settings/index.ts',
            'src/shared/types.ts',
            'web/src/routes/settings.tsx',
            'docs/media.md',
        ];
        for (const path of files) {
            expect(readProjectFile(path), path).not.toContain('subtitlePlaybackEnabled');
        }
    });
});
