import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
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
    <category>Current Affairs</category>
    <image src="http://example.com/news.jpg" />
    <icon src="http://example.com/news-icon.png" />
    <episode-num system="xmltv_ns">0.4.0/1</episode-num>
  </programme>
  <programme start="20240101130000 +0000" stop="20240101140000 +0000" channel="cnn">
    <title>CNN: The Movie</title>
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
        expect(news?.category).toBe('News / Current Affairs');
        expect(news?.image).toBe('http://example.com/news.jpg');
        expect(news?.icon).toBe('http://example.com/news-icon.png');
        expect(news?.start_timestamp).toBe(1704110400);
        expect(news?.stop_timestamp).toBe(1704114000);
        expect(news?.season).toBe(1);
        expect(news?.episode).toBe(5);
    });

    it('strips a duplicated channel name prefix from titles', async () => {
        const parsed = await extractXMLTVData(xmlPath);
        const movie = parsed.programmes.find(programme => programme.channel === 'cnn');
        expect(movie?.title).toBe('The Movie');
    });

    it('cleans programme titles even when the channel element appears later in the file', async () => {
        const outOfOrderPath = join(workDir, 'out-of-order.xml');
        await writeFile(outOfOrderPath, `<tv><programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="late"><title>Late Channel: A Show</title></programme><channel id="late"><display-name>Late Channel</display-name></channel></tv>`, 'utf8');
        const parsed = await extractXMLTVData(outOfOrderPath);
        expect(parsed.programmes[0]?.title).toBe('A Show');
    });

    it('parses channel and programme elements incrementally with CDATA and entity decoding', async () => {
        const streamingPath = join(workDir, 'streaming.xml');
        await writeFile(streamingPath, `<?xml version="1.0"?><tv><channel id="stream"><display-name>Stream &amp; News</display-name></channel><programme start="20240101120000 +0000" stop="20240101130000 +0000" channel="stream"><title><![CDATA[Live & Special]]></title><desc>News &amp; weather</desc></programme></tv>`, 'utf8');
        const parsed = await extractXMLTVData(streamingPath);
        expect(parsed.channels[0]?.tvg_name).toBe('Stream & News');
        expect(parsed.programmes[0]?.title).toBe('Live & Special');
        expect(parsed.programmes[0]?.description).toBe('News & weather');
    });

    it('streams gzip-compressed XMLTV without expanding the whole file in memory', async () => {
        const compressedPath = join(workDir, 'guide.xml.gz');
        await writeFile(compressedPath, gzipSync(Buffer.from(SAMPLE_XMLTV, 'utf8')));
        const parsed = await extractXMLTVData(compressedPath);
        expect(parsed.channels).toHaveLength(2);
        expect(parsed.programmes).toHaveLength(2);
        expect(parsed.programmes.find(programme => programme.channel === 'cnn')?.title).toBe('The Movie');
    });

    it('returns empty output for invalid XMLTV', async () => {
        const invalidPath = join(workDir, 'invalid.xml');
        await writeFile(invalidPath, '<not-tv></not-tv>', 'utf8');

        const parsed = await extractXMLTVData(invalidPath);
        expect(parsed.channels).toEqual([]);
        expect(parsed.programmes).toEqual([]);
    });

    it('cleans up the input stream when malformed XML causes a parser error', async () => {
        const malformedPath = join(workDir, 'malformed.xml');
        await writeFile(malformedPath, '<tv><channel id="broken"><display-name>Broken', 'utf8');
        const parsed = await extractXMLTVData(malformedPath);
        expect(parsed.channels).toEqual([]);
        expect(parsed.programmes).toEqual([]);
    });
});
