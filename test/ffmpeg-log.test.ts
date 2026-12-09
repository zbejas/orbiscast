import { describe, expect, it } from 'vitest';
import {
    appendFfmpegLine,
    AUDIO_SYNC_OPTIONS,
    buildScaleFilter,
    isUsefulFfmpegLine,
    KEYFRAME_INTERVAL_SECONDS,
    KEYFRAME_OPTIONS,
    LOW_LATENCY_INPUT_OPTIONS,
    profileEncoderPreset,
    profileInputOptions,
    profileOutputOptions,
} from '../src/modules/streaming/ffmpeg';

describe('isUsefulFfmpegLine', () => {
    it('keeps errors and stream information', () => {
        expect(isUsefulFfmpegLine('Stream #0:0: Video: h264, yuv420p, 1920x1080')).toBe(true);
        expect(isUsefulFfmpegLine('[hls @ 0x1] Failed to open segment 4')).toBe(true);
    });

    it('drops the banner and build metadata', () => {
        expect(isUsefulFfmpegLine('ffmpeg version 7.1 Copyright (c) 2000-2025')).toBe(false);
        expect(isUsefulFfmpegLine('built with gcc 14.2.0')).toBe(false);
        expect(isUsefulFfmpegLine('configuration: --enable-libzmq')).toBe(false);
        expect(isUsefulFfmpegLine('libavutil 59.39.100 / 59.39.100')).toBe(false);
        expect(isUsefulFfmpegLine('   ')).toBe(false);
    });
});

describe('appendFfmpegLine', () => {
    it('keeps only the last lines', () => {
        const lines: string[] = [];
        for (let index = 0; index < 5; index++) {
            appendFfmpegLine(lines, `error ${index}`, 3);
        }
        expect(lines).toEqual(['error 2', 'error 3', 'error 4']);
    });

    it('ignores noisy lines', () => {
        const lines: string[] = [];
        appendFfmpegLine(lines, 'ffmpeg version 7.1');
        expect(lines).toEqual([]);
    });
});

describe('AUDIO_SYNC_OPTIONS', () => {
    it('uses FFmpeg async resampling to keep transcoded audio aligned to timestamps', () => {
        expect(AUDIO_SYNC_OPTIONS).toEqual(['-af', 'aresample=async=1000:first_pts=0']);
    });
});

describe('LOW_LATENCY_INPUT_OPTIONS', () => {
    it('reserves aggressive low-buffer options for the explicit low-latency preset', () => {
        expect(LOW_LATENCY_INPUT_OPTIONS).toContain('low_delay');
        expect(LOW_LATENCY_INPUT_OPTIONS).not.toContain('lowdelay');
    });
});

describe('buildScaleFilter', () => {
    it('fits a 16:9 box without upscaling either dimension', () => {
        expect(buildScaleFilter(1080)).toBe(
            "scale=w='min(1920,iw)':h='min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
        );
        expect(buildScaleFilter(720)).toBe(
            "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"
        );
    });

    it('reserves a small bottom safe area for burned-in subtitles', () => {
        expect(buildScaleFilter(1080, 44)).toBe(
            "scale=w='min(1842,iw)':h='min(1036,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,pad=iw:ih+44:0:0:black"
        );
        expect(buildScaleFilter(1080, 0)).not.toContain('pad=');
    });
});

describe('KEYFRAME_OPTIONS', () => {
    it('keeps the Discord library one-second keyframe recovery cadence', () => {
        expect(KEYFRAME_INTERVAL_SECONDS).toBe(1);
        expect(KEYFRAME_OPTIONS).toEqual([
            '-force_key_frames',
            'expr:gte(t,n_forced*1)',
        ]);
    });
});

describe('IPTV Resilience FFmpeg profile', () => {
    it('adds resilient input probing, timestamp generation, corruption handling, and reconnect timeouts', () => {
        const options = profileInputOptions('iptv-resilience', 'iptv', 'https://provider.example/live.m3u8');
        expect(options).toContain('+genpts+discardcorrupt');
        expect(options).toContain('5000000');
        expect(options).toContain('30000000');
        expect(options).toContain('-reconnect');
        expect(options).toContain('-reconnect_on_network_error');
        expect(options).toContain('-reconnect_max_retries');
        expect(options).toContain('60');
    });

    it('uses a bounded muxing queue without changing Discord output format', () => {
        expect(profileOutputOptions('iptv-resilience')).toEqual([
            '-max_muxing_queue_size', '2048',
        ]);
    });

});


describe('Discord encoder presets', () => {
    it('uses fast encoding for resilience, the fastest preset for low latency, and medium for quality', () => {
        expect(profileEncoderPreset('default')).toBe('veryfast');
        expect(profileEncoderPreset('smooth')).toBe('superfast');
        expect(profileEncoderPreset('iptv-resilience')).toBe('veryfast');
        expect(profileEncoderPreset('low-latency')).toBe('ultrafast');
        expect(profileEncoderPreset('quality')).toBe('medium');
    });

    it('applies decode resilience to on-demand media and reconnects only HTTP sources', () => {
        const mediaHttp = profileInputOptions('iptv-resilience', 'media', 'https://media.example/movie.mp4');
        expect(mediaHttp).toContain('+discardcorrupt');
        expect(mediaHttp).toContain('-max_error_rate');
        expect(mediaHttp).toContain('-reconnect');
        expect(profileInputOptions('smooth', 'media', '/media/movie.mp4')).not.toContain('-reconnect');
        expect(profileInputOptions('iptv-resilience', 'iptv', 'udp://239.0.0.1:1234')).not.toContain('-reconnect');
    });
    it('uses reconnect options only for HTTP IPTV sources', () => {
        expect(profileInputOptions('smooth', 'iptv', 'https://provider.example/live')).toContain('-reconnect');
        expect(profileInputOptions('smooth', 'iptv', 'udp://239.0.0.1:1234')).not.toContain('-reconnect');
    });

    it('keeps aggressive low-buffer flags IPTV-specific while reconnecting HTTP media', () => {
        expect(profileInputOptions('low-latency', 'iptv', 'https://provider.example/live')).toContain('+nobuffer+discardcorrupt');
        const media = profileInputOptions('low-latency', 'media', 'https://media.example/movie.mp4');
        expect(media.some(option => option.includes('nobuffer'))).toBe(false);
        expect(media).toContain('-reconnect');
        expect(media).toContain('+discardcorrupt');
    });
});
