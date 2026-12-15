import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
    createChannelEmbed,
    createProgrammeEmbed,
    createStreamEmbed,
    isChannel,
    isProgramme,
} from '../src/modules/embeds';
import { ProgrammeEmbedProcessor } from '../src/modules/embeds/programme';
import { createAssetUrlBuilder, decodeAssetToken } from '../src/modules/assets';
import type { SettingsService } from '../src/modules/settings';
import type { ChannelEntry, ProgrammeEntry } from '../src/interfaces/iptv';

function makeChannel(name = 'BBC One', overrides: Partial<ChannelEntry> = {}): ChannelEntry {
    return {
        xui_id: 101,
        tvg_id: 'bbc1',
        tvg_name: name,
        group_title: 'UK',
        url: 'http://example.com/bbc1',
        ...overrides,
    };
}

function makeProgramme(overrides: Partial<ProgrammeEntry> = {}): ProgrammeEntry {
    const now = Math.floor(Date.now() / 1000);
    return {
        start: new Date((now - 60) * 1000).toISOString(),
        stop: new Date((now + 3600) * 1000).toISOString(),
        start_timestamp: now - 60,
        stop_timestamp: now + 3600,
        channel: 'bbc1',
        title: 'News',
        description: 'Daily news bulletin',
        category: 'News',
        created_at: new Date().toISOString(),
        ...overrides
    };
}

function makeBuilder(publicUrl = 'https://orbiscast.example') {
    const key = randomBytes(32);
    const settings = {
        getUi: () => ({ publicUrl }),
        getAssetSigningKey: () => key,
    } as unknown as SettingsService;
    return { builder: createAssetUrlBuilder(settings), key };
}

describe('type guards', () => {
    it('detects channels', () => {
        expect(isChannel(makeChannel())).toBe(true);
        expect(isChannel(makeProgramme())).toBe(false);
    });

    it('detects programmes', () => {
        expect(isProgramme(makeProgramme())).toBe(true);
        expect(isProgramme(makeChannel())).toBe(false);
    });
});

describe('createStreamEmbed', () => {
    it('includes now playing and upcoming sections', () => {
        const now = Math.floor(Date.now() / 1000);
        const upcoming = makeProgramme({
            start_timestamp: now + 3600,
            stop_timestamp: now + 7200,
            title: 'The Movie'
        });

        const embed = createStreamEmbed(makeChannel(), makeProgramme(), [upcoming]);
        const fieldNames = embed.data.fields?.map(field => field.name) ?? [];

        expect(embed.data.title).toContain('BBC One');
        expect(fieldNames).toContain('🔴 NOW PLAYING');
        expect(fieldNames).toContain('⏭️ UPCOMING');
    });

    it('handles a channel without programme information', () => {
        const embed = createStreamEmbed(makeChannel('CNN'));
        const nowPlaying = embed.data.fields?.find(field => field.name === '🔴 NOW PLAYING');

        expect(nowPlaying?.value).toContain('No current programme');
    });

    it('uses optional signed image URLs for the logo and programme artwork', () => {
        const channel = makeChannel('BBC One', {
            tvg_logo: 'https://provider.example/logo.png',
        });
        const programme = makeProgramme({
            image: 'https://provider.example/artwork.jpg',
        });
        const logoUrl = 'https://orbiscast.example/embed/assets/signed-logo';
        const artworkUrl = 'https://orbiscast.example/embed/assets/signed-artwork';

        const embed = createStreamEmbed(channel, programme, [], {
            channelLogoUrl: logoUrl,
            programmeImageUrl: artworkUrl,
        });

        expect(embed.data.thumbnail?.url).toBe(logoUrl);
        expect(embed.data.image?.url).toBe(artworkUrl);
    });

    it('omits images without signed URLs instead of using provider thumbnails', () => {
        const channel = makeChannel('BBC One', {
            tvg_logo: 'https://provider.example/logo.png',
        });
        const programme = makeProgramme({
            image: 'https://provider.example/artwork.jpg',
        });

        const embed = createStreamEmbed(channel, programme);

        expect(embed.data.thumbnail).toBeUndefined();
        expect(embed.data.image).toBeUndefined();
    });

    it('signs provider images when given an asset builder', () => {
        const { builder, key } = makeBuilder('https://orbiscast.example/');
        const channel = makeChannel('BBC One', {
            tvg_logo: 'https://provider.example/logo.png',
        });
        const programme = makeProgramme({
            image: 'https://provider.example/artwork.jpg',
        });

        const embed = createStreamEmbed(channel, programme, [], {
            assetUrlBuilder: builder,
        });

        const logoUrl = embed.data.thumbnail?.url ?? '';
        const artworkUrl = embed.data.image?.url ?? '';
        expect(logoUrl).toMatch(/^https:\/\/orbiscast\.example\/embed\/assets\/[A-Za-z0-9_-]+$/);
        expect(artworkUrl).toMatch(/^https:\/\/orbiscast\.example\/embed\/assets\/[A-Za-z0-9_-]+$/);
        expect(decodeAssetToken(logoUrl.split('/embed/assets/')[1] ?? '', key)).toEqual({
            kind: 'remote-image',
            url: 'https://provider.example/logo.png',
        });
        expect(decodeAssetToken(artworkUrl.split('/embed/assets/')[1] ?? '', key)).toEqual({
            kind: 'remote-image',
            url: 'https://provider.example/artwork.jpg',
        });
    });

    it('omits images when publicUrl is unset', () => {
        const { builder } = makeBuilder('');
        const channel = makeChannel('BBC One', {
            tvg_logo: 'https://provider.example/logo.png',
        });
        const programme = makeProgramme({
            image: 'https://provider.example/artwork.jpg',
        });

        expect(builder.buildUrl({ kind: 'remote-image', url: channel.tvg_logo! })).toBeNull();
        const embed = createStreamEmbed(channel, programme, [], {
            assetUrlBuilder: builder,
        });

        expect(embed.data.thumbnail).toBeUndefined();
        expect(embed.data.image).toBeUndefined();
    });
});

describe('channel and programme embeds', () => {
    it('uses signed channel logo URLs and omits direct remote logos', async () => {
        const channel = makeChannel('BBC One', {
            tvg_logo: 'https://provider.example/logo.png',
        });
        const signedUrl = 'https://orbiscast.example/embed/assets/signed-logo';

        const withSigned = await createChannelEmbed(channel, { channelLogoUrl: signedUrl });
        expect(withSigned.embed.data.thumbnail?.url).toBe(signedUrl);

        const withoutSigned = await createChannelEmbed(channel);
        expect(withoutSigned.embed.data.thumbnail).toBeUndefined();

        const { builder, key } = makeBuilder();
        const withBuilder = await createChannelEmbed(channel, { assetUrlBuilder: builder });
        const builtUrl = withBuilder.embed.data.thumbnail?.url ?? '';
        expect(decodeAssetToken(builtUrl.split('/embed/assets/')[1] ?? '', key)).toEqual({
            kind: 'remote-image',
            url: 'https://provider.example/logo.png',
        });
    });

    it('uses programme artwork image or icon through signed URLs', async () => {
        const programme = makeProgramme({ image: 'https://provider.example/artwork.jpg' });
        const signedUrl = 'https://orbiscast.example/embed/assets/signed-artwork';

        const withSigned = await createProgrammeEmbed(programme, { programmeImageUrl: signedUrl });
        expect(withSigned.embed.data.image?.url).toBe(signedUrl);

        const withoutSigned = await createProgrammeEmbed(programme);
        expect(withoutSigned.embed.data.image).toBeUndefined();

        const { builder, key } = makeBuilder();
        const withBuilder = await createProgrammeEmbed(programme, { assetUrlBuilder: builder });
        const builtUrl = withBuilder.embed.data.image?.url ?? '';
        expect(decodeAssetToken(builtUrl.split('/embed/assets/')[1] ?? '', key)).toEqual({
            kind: 'remote-image',
            url: 'https://provider.example/artwork.jpg',
        });

        const iconOnly = makeProgramme({ image: '', icon: 'https://provider.example/icon.png' });
        const iconEmbed = await createProgrammeEmbed(iconOnly, { assetUrlBuilder: builder });
        const iconUrl = iconEmbed.embed.data.image?.url ?? '';
        expect(decodeAssetToken(iconUrl.split('/embed/assets/')[1] ?? '', key)).toEqual({
            kind: 'remote-image',
            url: 'https://provider.example/icon.png',
        });

        const { builder: emptyBuilder } = makeBuilder('');
        const emptyEmbed = await createProgrammeEmbed(programme, {
            assetUrlBuilder: emptyBuilder,
        });
        expect(emptyEmbed.embed.data.image).toBeUndefined();
    });
});

describe('ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds', () => {
    it('marks the current programme as live in the main embed', () => {
        const embeds = ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds('BBC One', [makeProgramme()]);

        expect(embeds.length).toBeGreaterThan(0);
        expect(embeds[0]?.data.title).toContain('BBC One');
        expect(embeds[0]?.data.description).toContain('NOW LIVE');
    });

    it('returns no embeds when all programmes are in the past', () => {
        const past = makeProgramme({
            start_timestamp: Math.floor(Date.now() / 1000) - 7200,
            stop_timestamp: Math.floor(Date.now() / 1000) - 3600
        });
        expect(ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds('BBC One', [past])).toEqual([]);
    });

    it('uses signed channel logo and current programme artwork in the main embed', () => {
        const { builder, key } = makeBuilder();
        const programme = makeProgramme({ image: 'https://provider.example/artwork.jpg' });
        const logoUrl = 'https://orbiscast.example/embed/assets/signed-logo';

        const embeds = ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds(
            'BBC One',
            [programme],
            { channelLogoUrl: logoUrl, assetUrlBuilder: builder }
        );

        expect(embeds[0]?.data.thumbnail?.url).toBe(logoUrl);
        const artworkUrl = embeds[0]?.data.image?.url ?? '';
        expect(decodeAssetToken(artworkUrl.split('/embed/assets/')[1] ?? '', key)).toEqual({
            kind: 'remote-image',
            url: 'https://provider.example/artwork.jpg',
        });
    });

    it('omits guide images when publicUrl is unset', () => {
        const { builder } = makeBuilder('');
        const programme = makeProgramme({ image: 'https://provider.example/artwork.jpg' });
        const channelLogoUrl = builder.buildUrl({
            kind: 'remote-image',
            url: 'https://provider.example/logo.png',
        });
        const programmeImageUrl = builder.buildUrl({
            kind: 'remote-image',
            url: 'https://provider.example/artwork.jpg',
        });

        expect(channelLogoUrl).toBeNull();
        expect(programmeImageUrl).toBeNull();
        const embeds = ProgrammeEmbedProcessor.generateProgrammeInfoEmbeds(
            'BBC One',
            [programme],
            { channelLogoUrl, programmeImageUrl }
        );

        expect(embeds[0]?.data.thumbnail).toBeUndefined();
        expect(embeds[0]?.data.image).toBeUndefined();
    });
});

describe('ProgrammeEmbedProcessor.generateChannelListEmbed', () => {
    it('uses the same page size as the command (20, not 25)', () => {
        const channels = Array.from({ length: 25 }, (_, index) => makeChannel(`Channel ${index + 1}`));
        const embed = ProgrammeEmbedProcessor.generateChannelListEmbed(channels, null, 2, 3);

        // Page 2 starts at item 21 because itemsPerPage is 20.
        expect(embed.data.fields?.[0]?.name).toBe('Channels 21-30');
    });
});
