import { describe, expect, it, vi } from 'vitest';
import { isSupportedSpsProfile, rewriteSpsFailOpen } from '../src/modules/streaming/library-fixes';

describe('H.264 SPS fail-open handling', () => {
    it('rewrites known profiles when the dependency parser succeeds', () => {
        const sps = Buffer.from([0x67, 66, 0, 30, 1]);
        const rewritten = Buffer.from([0x67, 66, 0, 31, 1]);
        const rewrite = vi.fn(() => rewritten);
        expect(isSupportedSpsProfile(66)).toBe(true);
        expect(rewriteSpsFailOpen(sps, rewrite)).toBe(rewritten);
        expect(rewrite).toHaveBeenCalledOnce();
    });

    it('passes unsupported profile SPS through unchanged', () => {
        const sps = Buffer.from([0x67, 139, 0, 30, 1]);
        const rewrite = vi.fn(() => Buffer.from([0]));
        expect(isSupportedSpsProfile(139)).toBe(false);
        expect(rewriteSpsFailOpen(sps, rewrite)).toBe(sps);
        expect(rewrite).not.toHaveBeenCalled();
    });

    it('passes the original SPS through when rewriting throws', () => {
        const sps = Buffer.from([0x67, 100, 0, 30, 1]);
        const rewrite = vi.fn(() => { throw new Error('malformed SPS'); });
        const onFailure = vi.fn();
        expect(rewriteSpsFailOpen(sps, rewrite, onFailure)).toBe(sps);
        expect(rewrite).toHaveBeenCalledOnce();
        expect(onFailure).toHaveBeenCalledOnce();
    });

    it('passes truncated SPS data through without attempting to parse it', () => {
        const sps = Buffer.from([0x67]);
        const rewrite = vi.fn(() => Buffer.from([0]));
        expect(rewriteSpsFailOpen(sps, rewrite)).toBe(sps);
        expect(rewrite).not.toHaveBeenCalled();
    });
});
