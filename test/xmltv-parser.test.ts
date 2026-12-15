import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { extractXMLTVData } from '../src/modules/iptv/parsers/xmltv-parser';

const SAMPLE_XMLTV = `<?xml version="1.0" encoding="UTF-8"?>
<tv generator-info-name="test">
  <channel id="bbc1">
    <display-name>BBC One</display-name>
    <display-name>101</display-name>
    <icon src="http://example.com/bbc1.png" />
  </channel>
  <channel id="cnn">
    <display-name>CNN</display-name>
    <display-name>202</display-name>
  </channel>
  <programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="bbc1">
    <title>News</title>
    <desc>Daily news bulletin</desc>
    <category>News</category>
    <category>Weather</category>
    <icon src="http://example.com/news-icon.png" />
    <image type="poster">http://example.com/news.jpg</image>
    <episode-num system="xmltv_ns">0.4.0/1</episode-num>
  </programme>
  <programme start="20240101130000 +0000" stop="20240101140000 +0000" channel="cnn">
    <title>CNN: The Movie</title>
    <category>Film</category>
    <category>Talk</category>
    <icon src="http://example.com/cnn-icon.png" />
    <image src="http://example.com/cnn-movie.jpg" />
  </programme>
</tv>`;

let workDir: string;
let xmlPath: string;

beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'orbiscast-xmltv-'));
    xmlPath = join(workDir, 'guide.xml');
    await writeFile(xmlPath, SAMPLE_XMLTV, 'utf8');
});

afterAll(async () => {
    await rm(workDir, { recursive: true, force: true });
});

describe('extractXMLTVData', () => {
    it('extracts channels with names, numbers and icons', async () => {
        const parsed = await extractXMLTVData(xmlPath);

        expect(parsed.channels).toHaveLength(2);
        const bbc = parsed.channels.find(channel => channel.tvg_id === 'bbc1');
        expect(bbc?.tvg_name).toBe('BBC One');
        expect(bbc?.xui_id).toBe(101);
        expect(bbc?.tvg_logo).toBe('http://example.com/bbc1.png');
    });

    it('extracts programmes with parsed timestamps and episode info', async () => {
        const parsed = await extractXMLTVData(xmlPath);

        expect(parsed.programmes).toHaveLength(2);

        const news = parsed.programmes.find(programme => programme.channel === 'bbc1');
        expect(news?.title).toBe('News');
        expect(news?.description).toBe('Daily news bulletin');
        expect(news?.start_timestamp).toBe(1704110400);
        expect(news?.stop_timestamp).toBe(1704114000);
        expect(news?.season).toBe(1);
        expect(news?.episode).toBe(5);
        expect(news?.category).toBe('News / Weather');
        expect(news?.icon).toBe('http://example.com/news-icon.png');
        expect(news?.image).toBe('http://example.com/news.jpg');
    });

    it('extracts image URLs from src attributes and joins categories consistently', async () => {
        const parsed = await extractXMLTVData(xmlPath);
        const movie = parsed.programmes.find(programme => programme.channel === 'cnn');
        expect(movie?.category).toBe('Film / Talk');
        expect(movie?.icon).toBe('http://example.com/cnn-icon.png');
        expect(movie?.image).toBe('http://example.com/cnn-movie.jpg');
    });

    it('strips a duplicated channel name prefix from titles', async () => {
        const parsed = await extractXMLTVData(xmlPath);
        const movie = parsed.programmes.find(programme => programme.channel === 'cnn');
        expect(movie?.title).toBe('The Movie');
    });

    it('returns empty output for invalid XMLTV', async () => {
        const invalidPath = join(workDir, 'invalid.xml');
        await writeFile(invalidPath, '<not-tv></not-tv>', 'utf8');

        const parsed = await extractXMLTVData(invalidPath);
        expect(parsed.channels).toEqual([]);
        expect(parsed.programmes).toEqual([]);
    });

    it('returns empty output for malformed XML without throwing', async () => {
        const malformedPath = join(workDir, 'malformed.xml');
        await writeFile(malformedPath, '<tv><programme start="20240101', 'utf8');

        const parsed = await extractXMLTVData(malformedPath);
        expect(parsed.channels).toEqual([]);
        expect(parsed.programmes).toEqual([]);
    });
});
