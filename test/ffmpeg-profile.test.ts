import { describe, expect, it } from 'vitest';
import { FFMPEG_PROFILES } from '../src/shared/types';
import {
    clampReconnectDelayOptions,
    FFMPEG_PROFILE_PRESETS,
    filterFfmpegOptionsForUrl,
    getFfmpegProfileOptions,
    LOW_LATENCY_INPUT_OPTIONS,
    resolveFfmpegProfileOptions,
} from '../src/modules/streaming/ffmpeg';

describe('FFmpeg profile presets', () => {
    it('defines a preset for every shared profile', () => {
        expect(Object.keys(FFMPEG_PROFILE_PRESETS).sort()).toEqual([...FFMPEG_PROFILES].sort());
        for (const profile of FFMPEG_PROFILES) {
            const preset = getFfmpegProfileOptions(profile);
            expect(Array.isArray(preset.inputOptions)).toBe(true);
            expect(Array.isArray(preset.mediaInputOptions)).toBe(true);
            expect(Array.isArray(preset.outputOptions)).toBe(true);
            expect([...preset.inputOptions, ...preset.mediaInputOptions, ...preset.outputOptions]).not.toContain('lowdelay');
            expect([...preset.inputOptions, ...preset.mediaInputOptions, ...preset.outputOptions]).not.toContain('-af');
            expect([...preset.inputOptions, ...preset.mediaInputOptions, ...preset.outputOptions]).not.toContain('-filter:a');
        }
    });

    it('uses valid low_delay flags for low-latency', () => {
        const options = resolveFfmpegProfileOptions('low-latency', 'iptv');
        expect(options.inputOptions).toEqual(LOW_LATENCY_INPUT_OPTIONS);
        expect(options.inputOptions).toContain('low_delay');
        expect(options.inputOptions).not.toContain('lowdelay');
    });

    it('builds jitter-tolerant recommended and deeper iptv-resilience live options', () => {
        const recommended = resolveFfmpegProfileOptions('recommended', 'iptv').inputOptions;
        expect(recommended).toContain('+genpts+discardcorrupt');
        expect(recommended).toContain('-analyzeduration');
        expect(recommended).toContain('-probesize');
        expect(recommended).toContain('-reconnect');
        expect(recommended).toContain('-rw_timeout');
        expect(recommended).not.toContain('-re');

        const resilience = resolveFfmpegProfileOptions('iptv-resilience', 'iptv').inputOptions;
        expect(resilience).toContain('+genpts+discardcorrupt');
        expect(resilience).toContain('-err_detect');
        expect(resilience).toContain('ignore_err');
        expect(resilience).toContain('-reconnect');
        expect(resilience).toContain('-rw_timeout');
        const resilienceAnalyze = resilience[resilience.indexOf('-analyzeduration') + 1];
        const recommendedAnalyze = recommended[recommended.indexOf('-analyzeduration') + 1];
        expect(Number(resilienceAnalyze)).toBeGreaterThan(Number(recommendedAnalyze));
    });

    it('keeps provider media options free of live low-latency and -re flags', () => {
        for (const profile of FFMPEG_PROFILES) {
            const options = resolveFfmpegProfileOptions(profile, 'media');
            expect(options.inputOptions).toEqual(options.mediaInputOptions);
            expect(options.inputOptions).not.toContain('-re');
            expect(options.inputOptions).not.toContain('low_delay');
            expect(options.inputOptions).not.toContain('nobuffer');
            expect(options.inputOptions).not.toContain('-flush_packets');
            expect(options.inputOptions).not.toContain('-reconnect');
            expect(options.inputOptions).not.toContain('-max_delay');
        }
        expect(resolveFfmpegProfileOptions('low-latency', 'media').inputOptions).toEqual([]);
        expect(
            resolveFfmpegProfileOptions('default', 'media', { minimizeLatency: true })
                .inputOptions
        ).toEqual([]);
    });

    it('preserves legacy minimizeLatency only for the default IPTV profile', () => {
        expect(
            resolveFfmpegProfileOptions('default', 'iptv', { minimizeLatency: true })
                .inputOptions
        ).toEqual(LOW_LATENCY_INPUT_OPTIONS);
        expect(
            resolveFfmpegProfileOptions('default', 'iptv', { minimizeLatency: false })
                .inputOptions
        ).toEqual([]);
        const recommended = resolveFfmpegProfileOptions('recommended', 'iptv', {
            minimizeLatency: true,
        }).inputOptions;
        expect(recommended).not.toContain('low_delay');
        expect(recommended).not.toContain('nobuffer');
        expect(recommended).toContain('-reconnect');
    });

    it('falls back to default for an unknown profile name', () => {
        expect(getFfmpegProfileOptions('nope' as never)).toEqual({
            inputOptions: [],
            mediaInputOptions: [],
            outputOptions: [],
        });
    });

    it('clamps the streaming library reconnect delay override', () => {
        expect(
            clampReconnectDelayOptions([
                '-reconnect',
                '1',
                '-reconnect_delay_max',
                '5',
                '-reconnect_delay_max',
                '4294',
            ])
        ).toEqual(['-reconnect', '1', '-reconnect_delay_max', '5', '-reconnect_delay_max', '5']);
        expect(clampReconnectDelayOptions(['-reconnect_delay_max 4294', '-reconnect 1'])).toEqual([
            '-reconnect_delay_max 5',
            '-reconnect 1',
        ]);
    });

    it('removes HTTP-only reconnect options for local inputs', () => {
        const options = resolveFfmpegProfileOptions('recommended', 'iptv').inputOptions;
        const local = filterFfmpegOptionsForUrl(options, '/tmp/placeholder.mp4');
        expect(local).not.toContain('-reconnect');
        expect(local).not.toContain('-reconnect_delay_max');
        expect(local).toContain('+genpts+discardcorrupt');
        expect(local).toContain('-rw_timeout');
        expect(filterFfmpegOptionsForUrl(options, 'https://example.test/live.m3u8')).toEqual(
            options
        );
    });
});
