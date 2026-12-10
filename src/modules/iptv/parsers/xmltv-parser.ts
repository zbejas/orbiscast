import { createReadStream, promises as fs } from 'fs';
import { createGunzip } from 'node:zlib';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { getLogger } from '../../../utils/logger';
import { parseDate } from '../utils';
import type { ChannelEntry, ProgrammeEntry } from '../../../interfaces/iptv';

const logger = getLogger();

/**
 * Represents the complete parsed content from an XMLTV file
 */
export interface ParsedXMLTV {
    channels: ChannelEntry[];
    programmes: ProgrammeEntry[];
}

/**
 * Extracts complete channel and programme data from an XMLTV file.
 * 
 * @param filePath - Path to the XMLTV file
 * @returns Object containing arrays of channels and programmes
 */
type XmlNode = Record<string, any>;
type SaxTag = { name: string; attributes: Record<string, unknown> };
interface SaxParser extends NodeJS.ReadWriteStream {
    on(event: string, listener: (...args: any[]) => void): this;
}

const sax = createRequire(join(process.cwd(), 'package.json'))('sax') as {
    createStream(strict: boolean, options?: Record<string, unknown>): SaxParser;
};

/**
 * Reads XMLTV incrementally. Only one channel/programme element is assembled
 * at a time; the complete source string and complete XML document tree are
 * never held in memory together.
 */
export async function extractXMLTVData(filePath: string): Promise<ParsedXMLTV> {
    const output: ParsedXMLTV = { channels: [], programmes: [] };
    const parser = sax.createStream(true, { trim: false, normalize: false });
    let sawTvRoot = false;
    let currentKind: 'channel' | 'programme' | null = null;
    let currentNode: XmlNode | null = null;
    let currentChild: { name: string; attributes: Record<string, string>; text: string } | null = null;

    parser.on('opentag', (tag: SaxTag) => {
        const name = tag.name.toLowerCase();
        const attributes = Object.fromEntries(
            Object.entries(tag.attributes ?? {}).map(([key, value]) => [
                key,
                typeof value === 'object' && value !== null && 'value' in value
                    ? String((value as { value: unknown }).value)
                    : String(value),
            ])
        );
        if (name === 'tv') {
            sawTvRoot = true;
            return;
        }
        if (name === 'channel' || name === 'programme') {
            currentKind = name;
            currentNode = { $: attributes };
            currentChild = null;
            return;
        }
        if (currentNode && !currentChild) {
            currentChild = { name, attributes, text: '' };
        }
    });

    const appendText = (value: string) => {
        if (currentChild) currentChild.text += value;
    };
    parser.on('text', appendText);
    parser.on('cdata', appendText);

    parser.on('closetag', (rawName: string) => {
        const name = rawName.toLowerCase();
        if (!currentNode || !currentKind) return;
        if (currentChild && name === currentChild.name) {
            const child = Object.keys(currentChild.attributes).length > 0
                ? { $: currentChild.attributes, ...(currentChild.text ? { _: currentChild.text } : {}) }
                : currentChild.text;
            (currentNode[currentChild.name] ??= []).push(child);
            currentChild = null;
            return;
        }
        if (name === currentKind) {
            if (currentKind === 'channel') {
                try {
                    output.channels.push(extractChannelData(currentNode));
                } catch (error) {
                    logger.error(`Channel extraction failed for "${currentNode.$?.id || 'unknown'}": ${error}`);
                }
            } else {
                try {
                    output.programmes.push(buildProgrammeEntry(currentNode));
                } catch (error) {
                    const title = extractTextContent(currentNode['title']?.[0]) || 'unknown';
                    logger.error(`Programme extraction failed for "${title}": ${error}`);
                }
            }
            currentKind = null;
            currentNode = null;
            currentChild = null;
        }
    });

    try {
        const stats = await fs.stat(filePath);
        logger.debug(`Streaming XMLTV file: ${stats.size} bytes`);
        await new Promise<void>((resolve, reject) => {
            const input = createReadStream(filePath, { highWaterMark: 8 * 1024 });
            let gunzip: ReturnType<typeof createGunzip> | null = null;
            let settled = false;
            const destroyParser = parser as unknown as { destroy?: (error?: Error) => void };
            const cleanup = () => {
                input.destroy();
                gunzip?.destroy();
                destroyParser.destroy?.();
            };
            const fail = (error: unknown) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error instanceof Error ? error : new Error(String(error)));
            };
            const finish = () => {
                if (settled) return;
                settled = true;
                resolve();
            };

            input.once('error', fail);
            parser.once('error', fail);
            parser.once('end', finish);
            void (async () => {
                const handle = await fs.open(filePath, 'r');
                const signature = Buffer.alloc(2);
                try {
                    const { bytesRead } = await handle.read(signature, 0, 2, 0);
                    const isGzip = bytesRead === 2 && signature[0] === 0x1f && signature[1] === 0x8b;
                    if (isGzip) {
                        gunzip = createGunzip();
                        gunzip.once('error', fail);
                        input.pipe(gunzip).pipe(parser as unknown as NodeJS.WritableStream);
                    } else {
                        input.pipe(parser as unknown as NodeJS.WritableStream);
                    }
                } finally {
                    await handle.close();
                }
            })().catch(fail);
        });
    } catch (error) {
        logger.error(`XMLTV streaming parse failed: ${error}`);
        return output;
    }

    if (!sawTvRoot) {
        logger.error('Invalid XMLTV structure detected');
        return output;
    }

    logger.info(`Processing ${output.channels.length} channel entries`);
    logger.info(`Processing ${output.programmes.length} programme entries`);

    const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
    const channelNameMap = new Map<string, string>();
    for (let index = 0; index < output.channels.length; index += 1) {
        const channel = output.channels[index];
        if (!channel) continue;
        if (channel.tvg_id && channel.tvg_name) {
            channelNameMap.set(channel.tvg_id, channel.tvg_name);
        }
        if (index > 0 && index % 4096 === 0) await yieldToEventLoop();
    }

    // Channel elements are normally listed first in XMLTV, but providers are
    // not required to order them that way. Clean duplicate prefixes after the
    // complete channel map is available, without retaining raw programme nodes.
    for (let index = 0; index < output.programmes.length; index += 1) {
        const programme = output.programmes[index];
        if (!programme) continue;
        const channelName = channelNameMap.get(programme.channel);
        if (channelName && programme.title.startsWith(`${channelName}: `)) {
            programme.title = programme.title.substring(channelName.length + 2);
        }
        if (index > 0 && index % 4096 === 0) await yieldToEventLoop();
    }

    if (output.programmes.length > 0) await logProgrammeStatistics(output.programmes);
    return output;
}

/**
 * Extracts and structures channel data from raw XMLTV channel element.
 * 
 * @param channel - Raw channel data from XMLTV
 * @returns Structured channel entry
 */
function extractChannelData(channel: any): ChannelEntry {
    const channelId = channel.$.id;
    let channelName = '';
    let channelNum = '';

    // Extract channel name and number from display-name elements
    if (channel['display-name'] && Array.isArray(channel['display-name'])) {
        for (const nameElement of channel['display-name']) {
            const displayName = extractTextContent(nameElement);

            // Identify numeric-only display names as channel numbers
            if (/^\d+$/.test(displayName) && !channelNum) {
                channelNum = displayName;
            }
            // Use first non-numeric display name as primary channel name
            // This prevents "1 One Piece" format from being used when "One Piece" is available
            else if (!channelName || /^\d+\s/.test(channelName)) {
                channelName = displayName;
            }
        }
    }

    // Extract icon URL from channel metadata
    const iconUrl = channel['icon']?.[0]?.$?.src || '';

    logger.debug(`Extracted channel: ${channelId} -> ${channelName}`);

    return {
        xui_id: parseInt(channelNum) || 0,
        tvg_id: channelId,
        tvg_name: channelName,
        tvg_logo: iconUrl,
        group_title: '',
        url: '',
        created_at: new Date().toISOString(),
    };
}

/**
 * Builds a structured programme entry from raw XMLTV programme data.
 * 
 * @param programme - Raw programme data from XMLTV
 * @param channelNameMap - Map of channel IDs to names for title cleanup
 * @returns Structured programme entry
 * @throws Error if programme is missing required fields
 */
function buildProgrammeEntry(programme: XmlNode): ProgrammeEntry {
    // Extract text content fields
    let title = extractTextContent(programme['title']?.[0]);

    const description = extractTextContent(programme['desc']?.[0]);
    const category = (programme['category'] ?? [])
        .map((entry: unknown) => extractTextContent(entry))
        .filter(Boolean)
        .join(' / ');
    const subtitle = extractTextContent(programme['sub-title']?.[0]);
    const airDate = extractTextContent(programme['date']?.[0]);
    const image = extractImageUrl(programme['image']?.[0]);

    // Extract structured data
    const episodeInfo = extractEpisodeInfo(programme['episode-num']);
    const icon = extractImageUrl(programme['icon']?.[0]);
    const isRerun = programme['previously-shown'] !== undefined;

    // Extract timing information
    const startStr = programme.$.start;
    const stopStr = programme.$.stop;

    if (!startStr || !stopStr) {
        throw new Error(`Programme missing required start/stop times: ${title}`);
    }

    logger.debug(`Building programme entry "${title}" [${startStr} - ${stopStr}]`);

    const start = parseDate(startStr);
    const stop = parseDate(stopStr);

    if (start.getTime() === stop.getTime()) {
        logger.warn(`Programme "${title}" has identical start and stop times: ${startStr}`);
    }

    return {
        start: start.toISOString(),
        stop: stop.toISOString(),
        start_timestamp: Math.floor(start.getTime() / 1000),
        stop_timestamp: Math.floor(stop.getTime() / 1000),
        channel: programme.$.channel,
        title,
        description,
        category,
        subtitle,
        episode_num: episodeInfo.episodeNum,
        season: episodeInfo.season,
        episode: episodeInfo.episode,
        icon,
        image,
        date: airDate,
        previously_shown: isRerun,
        created_at: new Date().toISOString(),
    };
}

/**
 * Reads artwork URLs from XMLTV elements, which commonly store URLs in src attributes.
 */
function extractImageUrl(element: any): string {
    if (!element) return '';
    if (typeof element === 'string') return element.trim();
    const source = element.$?.src ?? element.src ?? element._;
    return typeof source === 'string' ? source.trim() : '';
}

/**
 * Extracts text content from an XMLTV element.
 * Handles both string values and structured objects with underscore property.
 * 
 * @param element - XML element that may contain text
 * @returns Extracted text or empty string if not found
 */
function extractTextContent(element: any): string {
    if (!element) {
        return '';
    }

    if (typeof element === 'string') {
        return element;
    } else if (element._) {
        return element._;
    }

    return '';
}

/**
 * Extracts episode information from XMLTV episode-num elements.
 * Handles xmltv_ns format (season.episode.part) with 0-based to 1-based conversion.
 * 
 * @param episodeElements - Array of episode-num elements
 * @returns Object with episode number string and optional season/episode numbers
 */
function extractEpisodeInfo(episodeElements: any[]): {
    episodeNum: string;
    season: number | undefined;
    episode: number | undefined;
} {
    let episodeNum = '';
    let season: number | undefined;
    let episode: number | undefined;

    if (episodeElements && Array.isArray(episodeElements)) {
        for (const element of episodeElements) {
            const system = element.$?.system;
            const rawValue = extractTextContent(element);

            if (rawValue) {
                episodeNum = rawValue;

                // Process xmltv_ns format: "season.episode.part"
                if (system === 'xmltv_ns') {
                    const segments = rawValue.split('.');
                    if (segments.length >= 2 && segments[0] && segments[1]) {
                        const seasonIndex = parseInt(segments[0]);
                        const episodeIndex = parseInt(segments[1]);

                        // Convert from 0-based to 1-based indexing
                        if (!isNaN(seasonIndex)) season = seasonIndex + 1;
                        if (!isNaN(episodeIndex)) episode = episodeIndex + 1;
                    }
                }
            }
        }
    }

    return { episodeNum, season, episode };
}

/**
 * Logs statistics about the parsed programme data.
 * Includes total count, channel count, and date range.
 * 
 * @param programmes - Array of programme entries
 */
async function logProgrammeStatistics(programmes: ProgrammeEntry[]): Promise<void> {
    const channelIds = new Set<string>();
    let min = Infinity;
    let max = -Infinity;
    for (let index = 0; index < programmes.length; index += 1) {
        const programme = programmes[index];
        if (!programme) continue;
        channelIds.add(programme.channel);
        if (programme.start_timestamp < min) min = programme.start_timestamp;
        if (programme.start_timestamp > max) max = programme.start_timestamp;
        if (index > 0 && index % 4096 === 0) {
            await new Promise<void>(resolve => setImmediate(resolve));
        }
    }
    logger.info(`Parsed ${programmes.length} programmes across ${channelIds.size} channels from XMLTV file`);
    if (programmes.length > 0) {
        const minDate = new Date(min * 1000);
        const maxDate = new Date(max * 1000);
        logger.info(`Programme date range: ${minDate.toISOString()} to ${maxDate.toISOString()}`);
    }
}
