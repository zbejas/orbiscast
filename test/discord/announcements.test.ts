import { describe, expect, it } from 'vitest';
import type { PlaybackStateDto } from '../../src/shared/types';
import {
    announcementDedupeKey,
    buildIptvAnnouncementEmbed,
    buildMediaAnnouncementEmbed,
    truncateText,
} from '../../src/modules/discord/announcements';

function state(overrides: Partial<PlaybackStateDto> = {}): PlaybackStateDto {
    return {
        mode: 'idle',
        title: null,
        subtitle: null,
        posterUrl: null,
        guildId: null,
        guildName: null,
        voiceChannelId: null,
        voiceChannelName: null,
        startedAt: null,
        positionMs: null,
        durationMs: null,
        positionUpdatedAt: null,
        viewers: 0,
        watching: [],
        paused: false,
        queueItemId: null,
        sourceId: null,
        sourceName: null,
        sourceKind: null,
        ...overrides,
    };
}

describe('announcementDedupeKey', () => {
    it('ignores idle and placeholder states', () => {
        expect(announcementDedupeKey(state({ mode: 'idle' }))).toBeNull();
        expect(
            announcementDedupeKey(
                state({ mode: 'placeholder', title: 'Plex', startedAt: 1000 })
            )
        ).toBeNull();
    });

    it('dedupes state updates and seeks for the same real run', () => {
        const iptv = state({
            mode: 'iptv',
            title: 'Sports One',
            subtitle: 'Sports',
            startedAt: 1000,
            iptvChannelId: 7,
        });
        const iptvUpdate = state({
            mode: 'iptv',
            title: 'Sports One',
            subtitle: 'Sports',
            startedAt: 1000,
            iptvChannelId: 7,
            viewers: 4,
            watching: [{ id: 'u1', displayName: 'Viewer' }],
        });
        expect(announcementDedupeKey(iptv)).toBe('1000:iptv:Sports One:7');
        expect(announcementDedupeKey(iptvUpdate)).toBe(announcementDedupeKey(iptv));

        const media = state({
            mode: 'media',
            title: 'Pilot',
            startedAt: 2000,
            sourceId: 1,
            itemId: 'episode-1',
            positionMs: 0,
        });
        const mediaSeek = state({
            mode: 'media',
            title: 'Pilot',
            startedAt: 2000,
            sourceId: 1,
            itemId: 'episode-1',
            positionMs: 60_000,
        });
        expect(announcementDedupeKey(media)).toBe('2000:media:Pilot:episode-1');
        expect(announcementDedupeKey(mediaSeek)).toBe(announcementDedupeKey(media));
    });

    it('changes keys for a new run or a different item', () => {
        const first = announcementDedupeKey(
            state({ mode: 'media', title: 'Pilot', startedAt: 2000, itemId: 'episode-1' })
        );
        const restarted = announcementDedupeKey(
            state({ mode: 'media', title: 'Pilot', startedAt: 2500, itemId: 'episode-1' })
        );
        const next = announcementDedupeKey(
            state({ mode: 'media', title: 'Pilot', startedAt: 2000, itemId: 'episode-2' })
        );
        expect(restarted).not.toBe(first);
        expect(next).not.toBe(first);
    });
});

describe('announcement embeds', () => {
    it('builds an IPTV embed with programme time, description, and images', () => {
        const embed = buildIptvAnnouncementEmbed({
            channelName: 'Sports One',
            channelGroup: 'Sports',
            programme: {
                title: 'NBA: Lakers at Celtics',
                description: 'Live from Boston.',
                startMs: Date.UTC(2026, 0, 1, 14, 0),
                stopMs: Date.UTC(2026, 0, 1, 15, 30),
            },
            channelLogoUrl: 'https://orbiscast.example/assets/logo',
            programmeImageUrl: 'https://orbiscast.example/assets/art',
        }).toJSON();

        expect(embed.title).toContain('Sports One');
        expect(embed.description).toContain('NBA: Lakers at Celtics');
        expect(embed.description).toContain('Time: 14:00 - 15:30 UTC');
        expect(embed.description).toContain('Live from Boston.');
        expect(embed.thumbnail?.url).toBe('https://orbiscast.example/assets/logo');
        expect(embed.image?.url).toBe('https://orbiscast.example/assets/art');
        expect(embed.fields?.find(field => field.name === 'Group')?.value).toBe('Sports');
    });

    it('omits IPTV images and handles missing guide data', () => {
        const embed = buildIptvAnnouncementEmbed({
            channelName: 'News One',
            channelLogoUrl: null,
            programmeImageUrl: null,
        }).toJSON();

        expect(embed.description).toContain('No guide data');
        expect(embed.thumbnail).toBeUndefined();
        expect(embed.image).toBeUndefined();
    });

    it('truncates long IPTV descriptions', () => {
        const long = 'x'.repeat(1000);
        const embed = buildIptvAnnouncementEmbed({
            channelName: long,
            programme: { title: long, description: long },
        }).toJSON();

        expect(embed.title?.length).toBeLessThanOrEqual(256);
        expect(embed.description?.length).toBeLessThanOrEqual(4096);
        expect(embed.description).toContain('...');
        expect(embed.description).not.toContain('x'.repeat(500));
    });

    it('builds a media embed with show, source, summary, and thumb', () => {
        const embed = buildMediaAnnouncementEmbed({
            title: 'Pilot',
            showTitle: 'The Show',
            description: 'A long summary that should be truncated.'.repeat(30),
            sourceName: 'Living Room',
            sourceKind: 'jellyfin',
            imageUrl: 'https://orbiscast.example/assets/thumb',
        }).toJSON();

        expect(embed.title).toContain('Pilot');
        expect(embed.description?.length).toBeLessThanOrEqual(400);
        expect(embed.description).toContain('...');
        expect(embed.fields?.find(field => field.name === 'Show')?.value).toBe('The Show');
        expect(embed.fields?.find(field => field.name === 'Source')?.value).toBe(
            'Living Room (jellyfin)'
        );
        expect(embed.image?.url).toBe('https://orbiscast.example/assets/thumb');
    });

    it('omits the media image when no URL is available', () => {
        const embed = buildMediaAnnouncementEmbed({
            title: 'Movie',
            sourceName: 'Plex',
            sourceKind: 'plex',
            imageUrl: null,
        }).toJSON();

        expect(embed.image).toBeUndefined();
        expect(embed.fields?.find(field => field.name === 'Source')?.value).toBe('Plex (plex)');
    });

    it('truncates helper output deterministically', () => {
        expect(truncateText('short', 10)).toBe('short');
        expect(truncateText('abcdefghijklmnop', 10)).toBe('abcdefg...');
        expect(truncateText('abcdef', 3)).toBe('abc');
    });
});
