import { describe, expect, it } from 'vitest';
import {
    classifyVoiceRoute,
    resolveAutoVoiceChannel,
    resolvePlaybackVoiceChannel,
} from '../../src/modules/discord/voice-routing';

describe('classifyVoiceRoute', () => {
    it('prefers WNBA over NBA and handles word boundaries', () => {
        expect(classifyVoiceRoute({ programmeTitle: 'WNBA: Aces at Liberty' })).toBe('wnba');
        expect(classifyVoiceRoute({ programmeTitle: 'NBA: Lakers at Celtics' })).toBe('nba');
        expect(
            classifyVoiceRoute({
                channelName: 'NBA TV',
                programmeTitle: 'WNBA: Aces at Liberty',
            })
        ).toBe('wnba');
        expect(classifyVoiceRoute({ programmeTitle: 'Unbalanced coverage' })).toBe('default');
        expect(classifyVoiceRoute({ channelName: 'Community News' })).toBe('default');
    });

    it('separates college football and basketball from pro leagues', () => {
        expect(classifyVoiceRoute({ programmeTitle: 'NCAAF: Alabama at Georgia' })).toBe('ncaaf');
        expect(classifyVoiceRoute({ programmeTitle: 'College Football: Rivalry Week' })).toBe(
            'ncaaf'
        );
        expect(classifyVoiceRoute({ programmeTitle: 'NCAA Football: Game Day' })).toBe('ncaaf');
        expect(classifyVoiceRoute({ programmeTitle: 'NFL: Chiefs at Bills' })).toBe('nfl');
        expect(classifyVoiceRoute({ programmeTitle: 'NCAAB: Duke at UNC' })).toBe('ncaab');
        expect(classifyVoiceRoute({ programmeTitle: 'College Basketball: Tournament' })).toBe(
            'ncaab'
        );
        expect(classifyVoiceRoute({ programmeTitle: 'NHL: Rangers at Bruins' })).toBe('nhl');
        expect(classifyVoiceRoute({ programmeTitle: 'MLB: Yankees at Red Sox' })).toBe('mlb');
    });

    it('matches soccer, tennis, and other sports keywords', () => {
        expect(classifyVoiceRoute({ programmeTitle: 'Premier League: Arsenal vs Chelsea' })).toBe(
            'epl'
        );
        expect(classifyVoiceRoute({ programmeTitle: 'EPL Matchday' })).toBe('epl');
        expect(classifyVoiceRoute({ programmeTitle: 'Soccer: Champions League' })).toBe('epl');
        expect(classifyVoiceRoute({ programmeTitle: 'ATP Tour: Quarterfinal' })).toBe('atp');
        expect(classifyVoiceRoute({ programmeTitle: 'WTA: Semifinal' })).toBe('wta');
        expect(classifyVoiceRoute({ programmeTitle: 'Tennis: Wimbledon' })).toBe('tennis');
        expect(classifyVoiceRoute({ programmeTitle: 'SportsCenter' })).toBe('other-sports');
        expect(classifyVoiceRoute({ programmeTitle: 'UFC Fight Night' })).toBe('other-sports');
        expect(classifyVoiceRoute({ programmeTitle: 'Golf: Final Round' })).toBe('other-sports');
    });

    it('classifies live streams and falls back to default', () => {
        expect(classifyVoiceRoute({ channelName: 'Live Stream 1' })).toBe('live-stream');
        expect(classifyVoiceRoute({ channelName: 'News 24/7' })).toBe('live-stream');
        expect(
            classifyVoiceRoute({ channelName: 'Channel 4', programmeTitle: 'Evening News' })
        ).toBe('default');
    });

    it('lets programme sports beat generic channel metadata', () => {
        expect(
            classifyVoiceRoute({
                channelName: 'Live Events',
                channelGroup: 'Live',
                programmeTitle: 'NFL Sunday: Chiefs at Bills',
            })
        ).toBe('nfl');
        expect(
            classifyVoiceRoute({
                channelName: 'NBA TV',
                channelGroup: 'Sports',
                programmeTitle: 'SportsCenter',
            })
        ).toBe('nba');
        expect(
            classifyVoiceRoute({
                programmeTitle: 'NFL Live',
                programmeCategory: 'Sports',
            })
        ).toBe('nfl');
    });
});

describe('resolveAutoVoiceChannel', () => {
    it('uses the category route and falls back to the default route', () => {
        expect(
            resolveAutoVoiceChannel(
                { nba: '222', default: '999' },
                { programmeTitle: 'NBA: Lakers at Celtics' }
            )
        ).toEqual({
            routeKey: 'nba',
            configuredRouteKey: 'nba',
            voiceChannelId: '222',
            usedDefaultFallback: false,
        });

        expect(
            resolveAutoVoiceChannel(
                { default: '999' },
                { programmeTitle: 'NBA: Lakers at Celtics' }
            )
        ).toEqual({
            routeKey: 'nba',
            configuredRouteKey: 'default',
            voiceChannelId: '999',
            usedDefaultFallback: true,
        });
    });

    it('returns no channel when neither the category nor default is routed', () => {
        expect(
            resolveAutoVoiceChannel(
                { nfl: '111' },
                { programmeTitle: 'NBA: Lakers at Celtics' }
            )
        ).toEqual({
            routeKey: 'nba',
            configuredRouteKey: null,
            voiceChannelId: null,
            usedDefaultFallback: false,
        });
        expect(resolveAutoVoiceChannel({}, { channelName: 'News' })).toEqual({
            routeKey: 'default',
            configuredRouteKey: null,
            voiceChannelId: null,
            usedDefaultFallback: false,
        });
    });
});

describe('resolvePlaybackVoiceChannel', () => {
    it('always prefers a manual voice channel', () => {
        expect(
            resolvePlaybackVoiceChannel({
                routes: { nba: '222' },
                explicitVoiceChannelId: 'manual-channel',
                context: { programmeTitle: 'NBA: Lakers at Celtics' },
            })
        ).toEqual({
            voiceChannelId: 'manual-channel',
            source: 'manual',
            routeKey: null,
            configuredRouteKey: null,
        });
    });

    it('treats omitted and auto values as automatic routing', () => {
        const context = { programmeTitle: 'NBA: Lakers at Celtics' };
        const routes = { nba: '222' };

        expect(resolvePlaybackVoiceChannel({ routes, context })).toEqual({
            voiceChannelId: '222',
            source: 'route',
            routeKey: 'nba',
            configuredRouteKey: 'nba',
        });
        expect(
            resolvePlaybackVoiceChannel({ routes, explicitVoiceChannelId: 'auto', context })
        ).toEqual({
            voiceChannelId: '222',
            source: 'route',
            routeKey: 'nba',
            configuredRouteKey: 'nba',
        });
        expect(
            resolvePlaybackVoiceChannel({
                routes: {},
                explicitVoiceChannelId: 'auto',
                context,
            })
        ).toEqual({
            voiceChannelId: null,
            source: 'none',
            routeKey: 'nba',
            configuredRouteKey: null,
        });
    });
});
