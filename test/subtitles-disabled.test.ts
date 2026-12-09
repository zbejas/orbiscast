import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const readProjectFile = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');

describe('optional subtitle playback controls', () => {
    it('gates both Media-page selectors behind the master setting', () => {
        const mediaPage = readProjectFile('web/src/routes/media.tsx');
        const currentSelect = mediaPage.match(/<Select\\b(?=[^>]*id="current-subtitles")[^>]*>/s)?.[0] ?? '';
        const itemSelect = mediaPage.match(/<Select\\b(?=[^>]*id="item-subtitles")[^>]*>/s)?.[0] ?? '';

        expect(currentSelect).toContain('disabled={!subtitlesEnabled || setSubtitle.isPending}');
        expect(itemSelect).toContain('disabled={!subtitlesEnabled}');
        expect(mediaPage.match(/const subtitlesEnabled = settings.data\\?\\.stream.subtitlePlaybackEnabled \\?\\? false;/g)).toHaveLength(2);
    });

    it('exposes an opt-in Settings switch and documents burn-in behavior', () => {
        const settingsPage = readProjectFile('web/src/routes/settings.tsx');
        const docs = readProjectFile('docs/media.md');

        expect(settingsPage).toContain('label="Enable subtitle playback"');
        expect(settingsPage).toContain('checked={form.subtitlePlaybackEnabled}');
        expect(docs).toContain('Subtitle playback is opt-in and disabled by default.');
    });
});
