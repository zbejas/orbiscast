import { useEffect, useMemo, useRef, useState } from 'react';
import {
    CalendarDays,
    ChevronLeft,
    ChevronRight,
    Clock,
    Info,
    LocateFixed,
    Play,
    Search,
    SlidersHorizontal,
    CalendarRange,
    Rows3,
    Tv,
} from 'lucide-react';
import { Link } from 'react-router';
import type { ProgrammeDto } from '@shared/types';
import {
    ChannelMark,
    Dialog,
    EmptyState,
    ErrorState,
    Skeleton,
    StatusPill,
    buttonStyles,
} from '@/components';
import { useDiscordStatus, useGuide, useNow, useStartIptvPlayback } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import {
    clamp,
    formatDay,
    GUIDE_TIME_ZONE,
    formatDuration,
    parseDateKey,
    shiftDateKey,
    toDateKey,
} from '@/lib/format';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function programmeAt(programmes: ProgrammeDto[], timestamp: number): ProgrammeDto | undefined {
    return programmes.find((programme) => programme.start <= timestamp && programme.stop > timestamp);
}

function programmeAfter(
    programmes: ProgrammeDto[],
    current: ProgrammeDto | undefined,
    timestamp: number
): ProgrammeDto | undefined {
    if (!current) return programmes.find((programme) => programme.start > timestamp);
    return programmes.find((programme) => programme.start >= current.stop);
}

type ProgrammeKind = 'movie' | 'series' | 'sports' | 'news' | 'documentary' | 'kids' | 'music' | 'other';

function programmeKind(programme: ProgrammeDto): ProgrammeKind {
    const category = (programme.category ?? '').toLocaleLowerCase();

    if (/movie|film|cinema/.test(category)) return 'movie';
    if (/sport|football|basketball|baseball|hockey|soccer|tennis|racing/.test(category)) return 'sports';
    if (/news|current affairs/.test(category)) return 'news';
    if (/documentary|docu/.test(category)) return 'documentary';
    if (/children|child|kids|cartoon|animation|family/.test(category)) return 'kids';
    if (/music|concert/.test(category)) return 'music';
    if (/series|episode|drama|comedy|soap|reality|talk show|show/.test(category)) return 'series';

    return 'other';
}

function guideTime(value: number): string {
    return new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
        timeZone: GUIDE_TIME_ZONE,
    }).format(new Date(value));
}

function guideTimeRange(start: number, stop: number): string {
    return `${guideTime(start)} - ${guideTime(stop)}`;
}

const TEAM_ABBREVIATIONS: Record<string, string> = {
    ATL: 'Atlanta', BOS: 'Boston', BUF: 'Buffalo', CHI: 'Chicago', CIN: 'Cincinnati',
    CLE: 'Cleveland', DAL: 'Dallas', DEN: 'Denver', DET: 'Detroit', GB: 'Green Bay',
    HOU: 'Houston', IND: 'Indianapolis', JAX: 'Jacksonville', KC: 'Kansas City',
    LAC: 'LA', LAR: 'LA Rams', LV: 'Las Vegas', MIA: 'Miami', MIN: 'Minnesota',
    NE: 'New England', NO: 'New Orleans', NYG: 'NY Giants', NYJ: 'NY Jets',
    PHI: 'Philadelphia', PIT: 'Pittsburgh', SEA: 'Seattle', SF: 'San Francisco',
    TB: 'Tampa Bay', TEN: 'Tennessee', WAS: 'Washington', ARI: 'Arizona',
    CAR: 'Carolina', MEM: 'Memphis', MIL: 'Milwaukee', PHX: 'Phoenix', BKN: 'Brooklyn',
    GSW: 'Golden State', NYK: 'New York', NOP: 'New Orleans', SAS: 'San Antonio',
    POR: 'Portland', SAC: 'Sacramento', TOR: 'Toronto', UTA: 'Utah', CHC: 'Chicago',
    CHW: 'Chicago', NYM: 'New York', STL: 'St. Louis', WSH: 'Washington',
    OKC: 'Oklahoma City', LAL: 'LA Lakers',
};

function readableProgrammeTitle(title: string): string {
    return title.replace(/\b[A-Z]{2,4}\b/g, token => TEAM_ABBREVIATIONS[token] ?? token);
}

function hourLabel(hour: number): string {
    const suffix = hour < 12 ? 'AM' : 'PM';
    const displayHour = hour % 12 || 12;
    return `${displayHour} ${suffix}`;
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'The guide did not load. Try again.';
}

export function GuidePanel() {
    const todayKey = toDateKey();
    const [day, setDay] = useState(todayKey);
    const [selected, setSelected] = useState<{ programme: ProgrammeDto; channelId: number; channelName: string } | null>(null);
    const [targetGuildId, setTargetGuildId] = useState('');
    const [targetVoiceChannelId, setTargetVoiceChannelId] = useState('auto');
    const [search, setSearch] = useState('');
    const [selectedGroup, setSelectedGroup] = useState('all');
    const [viewMode, setViewMode] = useState<'now' | 'timeline'>('timeline');
    const discord = useDiscordStatus();
    const startPlayback = useStartIptvPlayback();
    const availableGuilds = discord.data?.guilds.filter((guild) => guild.voiceChannels.length > 0) ?? [];
    const selectedGuild = availableGuilds.find((guild) => guild.id === targetGuildId) ?? availableGuilds[0];
    const selectedVoiceChannel = targetVoiceChannelId === 'auto' ? undefined : selectedGuild?.voiceChannels.find((channel) => channel.id === targetVoiceChannelId);
    const guide = useGuide(day);
    const now = useNow(30_000);
    const isToday = day === todayKey;
    const epgScrollRef = useRef<HTMLDivElement>(null);

    const dayStart = guide.data?.dayStart ?? parseDateKey(day);
    const dayEnd = guide.data?.dayEnd ?? dayStart + DAY_MS;
    const nowRatio = clamp((now - dayStart) / (dayEnd - dayStart), 0, 1);

    useEffect(() => {
        if (!guide.data || !isToday || viewMode !== 'timeline') return;
        const frame = window.requestAnimationFrame(() => {
            const viewport = epgScrollRef.current;
            const scroller = viewport?.firstElementChild as HTMLElement | null;
            if (!viewport || !scroller) return;
            const channelWidth = scroller.querySelector('.oc-epg-channel')?.getBoundingClientRect().width ?? 160;
            const timelineWidth = Math.max(0, scroller.scrollWidth - channelWidth);
            const currentOffset = channelWidth + timelineWidth * clamp((Date.now() - dayStart) / (dayEnd - dayStart), 0, 1);
            viewport.scrollTo({ left: Math.max(0, currentOffset - viewport.clientWidth * 0.35), behavior: 'auto' });
        });
        return () => window.cancelAnimationFrame(frame);
    }, [day, dayStart, dayEnd, guide.data, isToday, viewMode]);

    const programmesByChannel = useMemo(() => {
        const map = new Map<string, ProgrammeDto[]>();
        for (const programme of guide.data?.programmes ?? []) {
            const list = map.get(programme.channelTvgId) ?? [];
            list.push(programme);
            map.set(programme.channelTvgId, list);
        }
        return map;
    }, [guide.data]);

    const channels = guide.data?.channels ?? [];
    const groups = useMemo(
        () => [...new Set(channels.map((channel) => channel.group?.trim()).filter((group): group is string => Boolean(group)))].sort((a, b) => a.localeCompare(b)),
        [channels]
    );
    const visibleChannels = useMemo(() => {
        const term = search.trim().toLocaleLowerCase();
        return channels.filter((channel) => {
            if (selectedGroup !== 'all' && (channel.group ?? 'Ungrouped') !== selectedGroup) return false;
            if (!term) return true;
            const programmes = programmesByChannel.get(channel.tvgId ?? '') ?? [];
            const current = programmeAt(programmes, now);
            const next = programmeAfter(programmes, current, now);
            return [channel.name, channel.group ?? '', current?.title ?? '', next?.title ?? '']
                .some((value) => value.toLocaleLowerCase().includes(term))
                || programmes.some((programme) =>
                    programme.title.toLocaleLowerCase().includes(term)
                    || programme.category?.toLocaleLowerCase().includes(term)
                );
        });
    }, [channels, selectedGroup, search, programmesByChannel, now]);

    const jumpTimelineToNow = () => {
        const viewport = epgScrollRef.current;
        const scroller = viewport?.firstElementChild as HTMLElement | null;
        if (!viewport || !scroller) return;
        const channelWidth = scroller.querySelector('.oc-epg-channel')?.getBoundingClientRect().width ?? 208;
        const timelineWidth = Math.max(0, scroller.scrollWidth - channelWidth);
        const ratio = clamp((now - dayStart) / (dayEnd - dayStart), 0, 1);
        const currentOffset = channelWidth + timelineWidth * ratio;
        viewport.scrollTo({
            left: Math.max(0, currentOffset - viewport.clientWidth * 0.4),
            behavior: 'smooth',
        });
    };

    const dayLabel = (() => {
        if (isToday) return 'Today';
        if (day === shiftDateKey(todayKey, 1)) return 'Tomorrow';
        if (day === shiftDateKey(todayKey, -1)) return 'Yesterday';
        return formatDay(dayStart, GUIDE_TIME_ZONE);
    })();

    const changeDay = (offset: number) => {
        setDay(shiftDateKey(day, offset));
        setSelected(null);
    };

    return (
        <>
            <div className="space-y-4">
                <section className="flex flex-wrap items-center justify-between gap-3 rounded-[28px] border border-border/60 bg-surface px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                        <button
                            type="button"
                            aria-label="Previous day"
                            title="Previous day"
                            onClick={() => changeDay(-1)}
                            className="oc-control oc-icon-control inline-flex h-9 w-9 items-center justify-center rounded-md text-text-muted hover:bg-white/5 hover:text-text"
                        >
                            <ChevronLeft size={17} aria-hidden="true" />
                        </button>
                        <div className="min-w-[8.5rem] px-1 text-center">
                            <p className="text-sm font-medium leading-5 text-text">{dayLabel}</p>
                            <p className="text-[11px] leading-4 text-text-muted">{formatDay(dayStart, GUIDE_TIME_ZONE)}</p>
                        </div>
                        <button
                            type="button"
                            aria-label="Next day"
                            title="Next day"
                            onClick={() => changeDay(1)}
                            className="oc-control oc-icon-control inline-flex h-9 w-9 items-center justify-center rounded-md text-text-muted hover:bg-white/5 hover:text-text"
                        >
                            <ChevronRight size={17} aria-hidden="true" />
                        </button>
                        {!isToday ? (
                            <button
                                type="button"
                                onClick={() => {
                                    setDay(todayKey);
                                    setSelected(null);
                                }}
                                className={cn(buttonStyles({ variant: 'secondary', size: 'sm' }), 'ml-1')}
                            >
                                Today
                            </button>
                        ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
                        <StatusPill tone="live" dot>
                            {channels.length} visible
                        </StatusPill>
                        <span className="inline-flex items-center gap-1">
                            <Clock size={13} aria-hidden="true" className="text-text-faint" />
                            Eastern time
                        </span>
                    </div>
                </section>

                {channels.length > 0 ? (
                    <section className="grid gap-3 rounded-[24px] border border-border/60 bg-surface p-3 sm:grid-cols-[minmax(14rem,1.5fr)_minmax(10rem,1fr)_auto] sm:items-end">
                        <label className="block min-w-0 text-xs font-medium text-text-muted">
                            Find a channel or programme
                            <span className="relative mt-1.5 block">
                                <Search size={15} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-faint" />
                                <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search channels, groups, now and next…" className="h-10 w-full rounded-xl border border-border bg-raised pl-9 pr-3 text-sm text-text placeholder:text-text-faint focus:border-blurple focus:outline-none" />
                            </span>
                        </label>
                        <label className="block min-w-0 text-xs font-medium text-text-muted">
                            <span className="inline-flex items-center gap-1.5"><SlidersHorizontal size={13} aria-hidden="true" /> Channel group</span>
                            <select value={selectedGroup} onChange={(event) => setSelectedGroup(event.target.value)} className="mt-1.5 h-10 w-full rounded-xl border border-border bg-raised px-3 text-sm text-text">
                                <option value="all">All groups</option>
                                {groups.map((group) => <option key={group} value={group}>{group}</option>)}
                                <option value="Ungrouped">Ungrouped</option>
                            </select>
                        </label>
                        <div className="flex items-center justify-between gap-2 sm:justify-end">
                            <span className="text-xs tabular-nums text-text-muted">{visibleChannels.length} of {channels.length} channels</span>
                            <div className="inline-flex rounded-xl border border-border bg-raised p-1" role="group" aria-label="Guide view">
                                <button type="button" onClick={() => setViewMode('now')} aria-pressed={viewMode === 'now'} className={cn('inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors', viewMode === 'now' ? 'bg-primary-container text-on-primary-container' : 'text-text-muted hover:text-text')}>
                                    <Rows3 size={14} aria-hidden="true" /> Now & Next
                                </button>
                                <button type="button" onClick={() => setViewMode('timeline')} aria-pressed={viewMode === 'timeline'} className={cn('inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold transition-colors', viewMode === 'timeline' ? 'bg-primary-container text-on-primary-container' : 'text-text-muted hover:text-text')}>
                                    <CalendarRange size={14} aria-hidden="true" /> Timeline
                                </button>
                            </div>
                        </div>
                    </section>
                ) : null}

                {guide.isPending ? (
                    <div className="space-y-3 rounded-[28px] border border-border/60 bg-surface p-4" aria-hidden="true">
                        <Skeleton className="h-6 w-48" />
                        <Skeleton className="h-10 w-full" />
                        {[0, 1, 2, 3, 4].map((index) => (
                            <Skeleton key={index} className="h-12 w-full" />
                        ))}
                    </div>
                ) : guide.isError ? (
                    <section className="rounded-[28px] border border-border/60 bg-surface">
                        <ErrorState
                            title="The guide could not load"
                            message={errorMessage(guide.error)}
                            onRetry={() => void guide.refetch()}
                        />
                    </section>
                ) : channels.length === 0 ? (
                    <section className="rounded-[28px] border border-border/60 bg-surface">
                        <EmptyState
                            icon={Tv}
                            title="No visible channels"
                            description="Show at least one channel before opening the guide. Hidden channels are excluded from the timeline."
                            action={
                                <Link to="/channels" className={buttonStyles({ variant: 'primary', size: 'sm' })}>
                                    Curate channels
                                </Link>
                            }
                        />
                    </section>
                ) : (guide.data?.programmes.length ?? 0) === 0 ? (
                    <section className="rounded-[28px] border border-border/60 bg-surface">
                        <EmptyState
                            icon={CalendarDays}
                            title="No guide data for this day"
                            description="The channels are available, but the XMLTV guide has no programmes for this date. Refresh the source or choose another day."
                            action={
                                <Link to="/iptv" className={buttonStyles({ variant: 'secondary', size: 'sm' })}>
                                    Open sources
                                </Link>
                            }
                        />
                    </section>
                ) : (
                    <>
                        {visibleChannels.length === 0 ? (
                            <section className="rounded-[24px] border border-border/60 bg-surface px-5 py-10 text-center">
                                <Tv size={24} aria-hidden="true" className="mx-auto text-text-faint" />
                                <h2 className="mt-3 text-sm font-semibold text-text">No matching channels</h2>
                                <p className="mt-1 text-xs text-text-muted">Try a different search or choose another group.</p>
                                <button type="button" onClick={() => { setSearch(''); setSelectedGroup('all'); }} className={cn(buttonStyles({ variant: 'secondary', size: 'sm' }), 'mt-4')}>Clear filters</button>
                            </section>
                        ) : (
                            <>
                        <section className={cn("overflow-hidden rounded-[28px] border border-border/60 bg-surface", viewMode !== "now" && "hidden")}>
                            <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
                                <h2 className="text-sm font-semibold text-text">Now and next</h2>
                                <span className="text-[11px] text-text-muted">{visibleChannels.length} channels</span>
                            </div>
                            <ul className="divide-y divide-border">
                                {visibleChannels.map((channel) => {
                                    const programmes = programmesByChannel.get(channel.tvgId ?? '') ?? [];
                                    const current = programmeAt(programmes, now);
                                    const next = programmeAfter(programmes, current, now);
                                    return (
                                        <li key={channel.id} className="px-4 py-3">
                                            <div className="flex items-center gap-2.5">
                                                <ChannelMark name={channel.name} size="sm" src={channel.logo} />
                                                <div className="min-w-0 flex-1">
                                                    <p className="truncate text-sm font-medium text-text">
                                                        {channel.name}
                                                    </p>
                                                    <p className="truncate text-[11px] text-text-muted">
                                                        {channel.group ?? 'Ungrouped'}
                                                    </p>
                                                </div>
                                            </div>
                                            {current ? (
                                                <button
                                                    type="button"
                                                    onClick={() =>
                                                        setSelected({
                                                            programme: current,
                                                            channelId: channel.id,
                                                            channelName: channel.name,
                                                        })
                                                    }
                                                    className="mt-2.5 flex w-full items-center gap-2 rounded-md border border-border bg-raised px-2.5 py-2 text-left hover:border-border-strong"
                                                >
                                                    <StatusPill tone="live" pulse dot>
                                                        Now
                                                    </StatusPill>
                                                    <span className="min-w-0 flex-1">
                                                        <span className="block truncate text-xs font-medium text-text">
                                                            {readableProgrammeTitle(current.title)}
                                                        </span>
                                                        <span className="block text-[11px] text-text-muted">
                                                            {guideTimeRange(current.start, current.stop)}
                                                        </span>
                                                        <span className="mt-1 block h-1 overflow-hidden rounded-full bg-border">
                                                            <span className="block h-full rounded-full bg-live" style={{ width: `${clamp(((now - current.start) / (current.stop - current.start)) * 100, 0, 100)}%` }} />
                                                        </span>
                                                    </span>
                                                    <ChevronRight
                                                        size={14}
                                                        aria-hidden="true"
                                                        className="shrink-0 text-text-faint"
                                                    />
                                                </button>
                                            ) : (
                                                <p className="mt-2.5 rounded-md border border-border bg-raised px-2.5 py-2 text-xs text-text-muted">
                                                    No programme airing right now
                                                </p>
                                            )}
                                            {next ? (
                                                <button
                                                    type="button"
                                                    onClick={() => setSelected({ programme: next, channelId: channel.id, channelName: channel.name })}
                                                    className="mt-1.5 flex w-full items-center gap-2 rounded-md px-2.5 py-1 text-left hover:bg-white/5"
                                                    aria-label={`View ${readableProgrammeTitle(next.title)}, next on ${channel.name}`}
                                                >
                                                    <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-text-muted">Next</span>
                                                    <span className="min-w-0 flex-1 truncate text-xs text-text-muted">{readableProgrammeTitle(next.title)}</span>
                                                    <span className="shrink-0 font-mono text-[11px] text-text-faint">{guideTime(next.start)}</span>
                                                    <ChevronRight size={13} aria-hidden="true" className="shrink-0 text-text-faint" />
                                                </button>
                                            ) : null}
                                        </li>
                                    );
                                })}
                            </ul>
                        </section>

                        <section className={cn("overflow-hidden rounded-[28px] border border-border/60 bg-surface", viewMode !== "timeline" && "hidden")}>
                            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
                                <div className="flex min-w-0 items-center gap-3">
                                    <div className="min-w-0">
                                        <h2 className="text-sm font-semibold text-text">Programme timeline</h2>
                                        <p className="mt-0.5 text-[11px] text-text-muted">
                                            {visibleChannels.length} channels <span aria-hidden="true">·</span> {dayLabel} <span aria-hidden="true">·</span> 24-hour schedule
                                        </p>
                                    </div>
                                    {isToday ? (
                                        <StatusPill tone="live" dot pulse>Live</StatusPill>
                                    ) : null}
                                </div>
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="hidden items-center gap-1 text-[11px] text-text-muted sm:inline-flex">
                                        <Info size={13} aria-hidden="true" className="text-text-faint" />
                                        Select any programme for details and playback.
                                    </span>
                                    {isToday ? (
                                        <button
                                            type="button"
                                            onClick={jumpTimelineToNow}
                                            className={cn(buttonStyles({ variant: 'secondary', size: 'sm' }), 'gap-1.5')}
                                        >
                                            <LocateFixed size={13} aria-hidden="true" />
                                            Jump to now
                                        </button>
                                    ) : null}
                                </div>
                            </div>

                            <div ref={epgScrollRef} className="oc-epg-scroll">
                                <div className="oc-epg-scroller relative">
                                    <div className="oc-epg-head grid grid-cols-[13rem_minmax(0,1fr)]">
                                        <div className="oc-epg-channel flex h-10 items-center px-3 text-[11px] font-semibold uppercase tracking-[0.07em] text-text-muted">
                                            Channel
                                        </div>
                                        <div className="relative h-10">
                                            <div className="grid h-full grid-cols-[repeat(24,minmax(0,1fr))]">
                                                {HOURS.map((hour) => (
                                                    <div
                                                        key={hour}
                                                        className="border-l border-border/60 pl-1.5 pt-2 font-mono text-[11px] tabular-nums text-text-faint first:border-l-0"
                                                    >
                                                        {hourLabel(hour)}
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    </div>

                                    {visibleChannels.map((channel) => {
                                        const programmes = programmesByChannel.get(channel.tvgId ?? '') ?? [];
                                        return (
                                            <div
                                                key={channel.id}
                                                className="grid grid-cols-[13rem_minmax(0,1fr)] border-t border-border"
                                            >
                                                <div className="oc-epg-channel flex h-full min-h-[7.5rem] items-center gap-2.5 px-3">
                                                    <ChannelMark name={channel.name} size="sm" src={channel.logo} />
                                                    <div className="min-w-0">
                                                        <p className="truncate text-xs font-medium text-text">
                                                            {channel.name}
                                                        </p>
                                                        <p className="truncate text-[11px] text-text-muted">
                                                            {channel.group ?? 'Ungrouped'}
                                                        </p>
                                                    </div>
                                                </div>
                                                <div className="relative h-[7.5rem]">
                                                    <div className="pointer-events-none absolute inset-0 grid grid-cols-[repeat(24,minmax(0,1fr))]">
                                                        {HOURS.map((hour) => (
                                                            <div
                                                                key={hour}
                                                                className="border-l border-border/40 first:border-l-0"
                                                            />
                                                        ))}
                                                    </div>
                                                    {programmes.map((programme) => {
                                                        const left =
                                                            ((programme.start - dayStart) / (dayEnd - dayStart)) * 100;
                                                        const width =
                                                            ((programme.stop - programme.start) /
                                                                (dayEnd - dayStart)) *
                                                            100;
                                                        const active =
                                                            isToday &&
                                                            programme.start <= now &&
                                                            programme.stop > now;
                                                        return (
                                                            <button
                                                                key={programme.id}
                                                                type="button"
                                                                title={`${readableProgrammeTitle(programme.title)}, ${guideTimeRange(programme.start, programme.stop)}`}
                                                                onClick={() =>
                                                                    setSelected({
                                                                        programme,
                                                                        channelId: channel.id,
                                                                        channelName: channel.name,
                                                                    })
                                                                }
                                                                className="oc-epg-programme"
                                                                data-current={active ? 'true' : undefined}
                                                                data-kind={programmeKind(programme)}
                                                                data-artwork={programme.image || programme.icon ? 'true' : undefined}
                                                                style={{
                                                                    left: `${left}%`,
                                                                    width: `calc(${width}% - 2px)`,
                                                                }}
                                                            >
                                                                {programme.image || programme.icon ? (
                                                                    <>
                                                                        <img
                                                                            src={programme.image || programme.icon || undefined}
                                                                            alt=""
                                                                            loading="lazy"
                                                                            decoding="async"
                                                                            className="oc-epg-artwork"
                                                                            onError={(event) => { event.currentTarget.style.display = 'none'; }}
                                                                        />
                                                                        <span className="oc-epg-artwork-shade" aria-hidden="true" />
                                                                    </>
                                                                ) : null}
                                                                <span className="oc-epg-programme-content">
                                                                    <span className="flex min-w-0 items-start gap-1.5">
                                                                        {active ? <span className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-live" aria-hidden="true" /> : null}
                                                                        <span className="oc-epg-programme-title">{readableProgrammeTitle(programme.title)}</span>
                                                                    </span>
                                                                    <span className="mt-1.5 block truncate font-mono text-[10px] tabular-nums text-white/80">
                                                                        {guideTimeRange(programme.start, programme.stop)}
                                                                    </span>
                                                                    {programme.category ? (
                                                                        <span className="mt-1 block truncate text-[10px] text-white/70">{programme.category}</span>
                                                                    ) : null}
                                                                </span>
                                                            </button>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        );
                                    })}

                                    {isToday ? (
                                        <div
                                            className="pointer-events-none absolute bottom-0 left-[13rem] right-0 top-10 z-[5]"
                                            aria-hidden="true"
                                        >
                                            <div
                                                className="oc-epg-now"
                                                style={{ left: `${nowRatio * 100}%` }}
                                            >
                                                <span className="absolute left-1/2 top-1 -translate-x-1/2 rounded-full bg-blurple px-1.5 py-0.5 text-[11px] font-semibold uppercase leading-none tracking-[0.06em] text-white">
                                                    Now
                                                </span>
                                            </div>
                                        </div>
                                    ) : null}
                                </div>
                            </div>
                        </section>
                            </>
                        )}
                    </>
                )}
            </div>

            <Dialog
                open={selected !== null}
                onClose={() => setSelected(null)}
                title={selected?.programme.title ?? 'Programme'}
                description={
                    selected
                        ? `${selected.channelName} · ${guideTimeRange(selected.programme.start, selected.programme.stop)}`
                        : undefined
                }
                footer={
                    <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div className="grid flex-1 grid-cols-1 gap-2 sm:grid-cols-2">
                            <label className="block text-xs text-text-muted">
                                Discord server
                                <select
                                    value={selectedGuild?.id ?? ''}
                                    onChange={(event) => {
                                        setTargetGuildId(event.target.value);
                                        setTargetVoiceChannelId('');
                                    }}
                                    disabled={availableGuilds.length === 0}
                                    className="mt-1 h-9 w-full rounded-md border border-border bg-raised px-2 text-sm text-text"
                                >
                                    {availableGuilds.length === 0 ? <option value="">No voice channels found</option> : null}
                                    {availableGuilds.map((guild) => <option key={guild.id} value={guild.id}>{guild.name}</option>)}
                                </select>
                            </label>
                            <label className="block text-xs text-text-muted">
                                Voice channel
                                <select
                                    value={targetVoiceChannelId}
                                    onChange={(event) => setTargetVoiceChannelId(event.target.value)}
                                    disabled={!selectedGuild}
                                    className="mt-1 h-9 w-full rounded-md border border-border bg-raised px-2 text-sm text-text"
                                >
                                    <option value="auto">Automatic league routing</option>
                                    {selectedGuild?.voiceChannels.map((channel) => <option key={channel.id} value={channel.id}>{channel.name}</option>)}
                                </select>
                            </label>
                        </div>
                        <div className="flex shrink-0 gap-2">
                            <button
                                type="button"
                                className={buttonStyles({ variant: 'secondary' })}
                                onClick={() => setSelected(null)}
                            >
                                Close
                            </button>
                            <button
                                type="button"
                                className={buttonStyles({ variant: 'primary' })}
                                disabled={!selected || !selectedGuild || (targetVoiceChannelId !== 'auto' && !selectedVoiceChannel) || startPlayback.isPending}
                                onClick={() => {
                                    if (!selected || !selectedGuild) return;
                                    startPlayback.mutate({
                                        channelId: selected.channelId,
                                        guildId: selectedGuild.id,
                                        ...(targetVoiceChannelId === 'auto' ? {} : { voiceChannelId: targetVoiceChannelId }),
                                    });
                                }}
                            >
                                <Play size={14} aria-hidden="true" />
                                {startPlayback.isPending ? 'Starting…' : 'Play in Discord'}
                            </button>
                        </div>
                    </div>
                }
            >
                {startPlayback.isError ? <p className="mb-3 text-sm text-danger">{startPlayback.error.message}</p> : null}
                {selected ? (
                    <div className="space-y-4">
                        <div className="flex flex-wrap items-center gap-2">
                            {selected.programme.start <= now && selected.programme.stop > now ? (
                                <StatusPill tone="live" pulse>
                                    On now
                                </StatusPill>
                            ) : null}
                            {selected.programme.category ? (
                                <StatusPill tone="neutral" dot={false}>
                                    {selected.programme.category}
                                </StatusPill>
                            ) : null}
                            <span className="inline-flex items-center gap-1 text-xs text-text-muted">
                                <Clock size={13} aria-hidden="true" />
                                {formatDuration(selected.programme.stop - selected.programme.start)}
                            </span>
                        </div>
                        <p className="text-sm leading-relaxed text-text-muted">
                            {selected.programme.description}
                        </p>
                        <dl className="grid grid-cols-2 gap-3 border-t border-border pt-4 text-xs">
                            <div>
                                <dt className="text-text-muted">Starts</dt>
                                <dd className="mt-0.5 font-mono tabular-nums text-text">
                                    {guideTime(selected.programme.start)}
                                </dd>
                            </div>
                            <div>
                                <dt className="text-text-muted">Ends</dt>
                                <dd className="mt-0.5 font-mono tabular-nums text-text">
                                    {guideTime(selected.programme.stop)}
                                </dd>
                            </div>
                        </dl>
                    </div>
                ) : null}
            </Dialog>
        </>
    );
}
