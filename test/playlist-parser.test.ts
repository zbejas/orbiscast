import { describe, expect, it } from 'vitest';
import { fromPlaylistLine } from '../src/modules/iptv/parsers/playlist-parser';

describe('fromPlaylistLine', () => {
    it('parses the original xui-style format', () => {
        const line = '#EXTINF:-1 channelID="123" tvg-chno="5" tvg-name="BBC One" tvg-id="bbc1" tvg-logo="http://example.com/bbc1.png" group-title="UK: | News",BBC One';
        const channel = fromPlaylistLine(line);

        expect(channel).not.toBeNull();
        expect(channel?.xui_id).toBe(123);
        expect(channel?.tvg_id).toBe('bbc1');
        expect(channel?.tvg_name).toBe('BBC One');
        expect(channel?.tvg_logo).toBe('http://example.com/bbc1.png');
        expect(channel?.group_title).toBe('UK: | News');
        expect(channel?.country).toBe('UK');
    });

    it('parses the alternative attribute format', () => {
        const line = '#EXTINF:-1 tvg-id="cnn" tvg-name="CNN" tvg-logo="http://example.com/cnn.png" group-title="US",CNN HD';
        const channel = fromPlaylistLine(line);

        expect(channel?.tvg_id).toBe('cnn');
        expect(channel?.tvg_name).toBe('CNN');
        expect(channel?.country).toBe('US');
    });

    it('falls back to the display name when tvg-name is missing', () => {
        const line = '#EXTINF:-1 tvg-id="discovery" group-title="Docs",Discovery Channel';
        const channel = fromPlaylistLine(line);

        expect(channel?.tvg_id).toBe('discovery');
        expect(channel?.tvg_name).toBe('Discovery Channel');
    });

    it('returns null for non EXTINF lines', () => {
        expect(fromPlaylistLine('http://example.com/stream')).toBeNull();
    });

    it('parses attributes in any order with mixed quote styles', () => {
        const line =
            "#EXTINF:-1 group-title='UK: | Docs' tvg-logo=http://example.com/docs.png tvg-name='Docs One' tvg-id=docs1,Docs One HD";
        const channel = fromPlaylistLine(line);

        expect(channel).not.toBeNull();
        expect(channel?.tvg_id).toBe('docs1');
        expect(channel?.tvg_name).toBe('Docs One');
        expect(channel?.tvg_logo).toBe('http://example.com/docs.png');
        expect(channel?.group_title).toBe('UK: | Docs');
        expect(channel?.country).toBe('UK');
    });

    it('parses unquoted values and accepts commas inside quoted attributes', () => {
        const line =
            '#EXTINF:-1 tvg-id="weather" group-title="News, Weather" tvg-name="Weather Now" tvg-logo="http://example.com/weather.png",Weather Now HD';
        const channel = fromPlaylistLine(line);

        expect(channel?.tvg_id).toBe('weather');
        expect(channel?.tvg_name).toBe('Weather Now');
        expect(channel?.tvg_logo).toBe('http://example.com/weather.png');
        expect(channel?.group_title).toBe('News, Weather');
    });

    it('uses the display name after a quoted comma when tvg-name is absent', () => {
        const line = '#EXTINF:-1 tvg-id="mix" group-title="News, Weather",Mixed Channel';
        const channel = fromPlaylistLine(line);

        expect(channel?.tvg_id).toBe('mix');
        expect(channel?.tvg_name).toBe('Mixed Channel');
        expect(channel?.group_title).toBe('News, Weather');
    });

    it('reads channelID regardless of attribute order', () => {
        const line =
            '#EXTINF:-1 group-title="News" tvg-id="alpha" tvg-name="Alpha" channelID="42",Alpha HD';
        const channel = fromPlaylistLine(line);

        expect(channel?.xui_id).toBe(42);
        expect(channel?.tvg_id).toBe('alpha');
        expect(channel?.tvg_name).toBe('Alpha');
    });
});
