import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
    CalendarDays,
    ChevronLeft,
    ChevronRight,
    Clock,
    Info,
    List,
    LocateFixed,
    Play,
    Search,
    Tv,
    X,
} from 'lucide-react';
import { Link } from 'react-router';
import type { ChannelDto, ProgrammeDto } from '@shared/types';
import {
    Button,
    ChannelMark,
    Dialog,
    EmptyState,
    ErrorState,
    Field,
    Input,
    Notice,
    Select,
    Skeleton,
    StatusPill,
    buttonStyles,
    useToast,
} from '@/components';
import {
    useDiscordStatus,
    useGuide,
    useNow,
    usePlayIptv,
    usePlayback,
    useSettings,
    useUpdateRecentVoiceChannels,
} from '@/lib/hooks';
import { cn } from '@/lib/cn';
import {
    clamp,
    formatCount,
    formatDay,
    formatDuration,
    formatTime,
    formatTimeRange,
    getDayBounds,
    shiftDateKey,
    toDateKey,
} from '@/lib/format';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

function programmeKey(sourceId: number | null | undefined, tvgId: string | null | undefined): string {
    return `${sourceId ?? ''}:${tvgId ?? ''}`;
}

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

function splitCategories(category: string | null | undefined): string[] {
    if (!category) return [];
    return category
        .split(' / ')
        .map((value) => value.trim())
        .filter(Boolean);
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : 'The guide did not load. Try again.';
}

function ChannelLogo({ channel }: { channel: ChannelDto }) {
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        setFailed(false);
    }, [channel.id, channel.logo]);

    if (!channel.logo || failed) {
        return <ChannelMark name={channel.name} size="sm" />;
    }

    return (
        <img
            src={`/api/channels/${channel.id}/logo`}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
            className="oc-channel-mark h-8 w-8 shrink-0 rounded-md object-contain p-0.5"
        />
    );
}

function ProgrammeArtwork({
    programme,
    alt = '',
    className,
}: {
    programme: ProgrammeDto;
    alt?: string;
    className?: string;
}) {
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        setFailed(false);
    }, [programme.id, programme.image, programme.icon]);

    if ((!programme.image && !programme.icon) || failed) {
        return null;
    }

    return (
        <img
            src={`/api/guide/programmes/${programme.id}/artwork`}
            alt={alt}
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
            className={cn('rounded object-cover', className)}
        />
    );
}

function ProgrammeDialog({
    selection,
    timezone,
    now,
    onClose,
}: {
    selection: { programme: ProgrammeDto; channel: ChannelDto };
    timezone: string;
    now: number;
    onClose: () => void;
}) {
    const { programme, channel } = selection;
    const toast = useToast();
    const discord = useDiscordStatus();
    const settings = useSettings();
    const playback = usePlayback();
    const playIptv = usePlayIptv();
    const updateRecentChannels = useUpdateRecentVoiceChannels();

    const guilds = useMemo(
        () => (discord.data?.guilds ?? []).filter((guild) => guild.voiceChannels.length > 0),
        [discord.data]
    );
    const guildsById = useMemo(() => new Map(guilds.map((guild) => [guild.id, guild])), [guilds]);
    const recentChannels = settings.data?.recentVoiceChannels ?? [];

    const defaultChannelForGuild = (guildId: string): string => {
        const guild = guildsById.get(guildId);
        if (!guild) return '';
        const recentMatch = recentChannels.find(
            (entry) =>
                entry.guildId === guild.id &&
                guild.voiceChannels.some((voiceChannel) => voiceChannel.id === entry.channelId)
        );
        if (recentMatch) return recentMatch.channelId;
        if (
            playback.data?.guildId === guild.id &&
            playback.data.voiceChannelId &&
            guild.voiceChannels.some((voiceChannel) => voiceChannel.id === playback.data?.voiceChannelId)
        ) {
            return playback.data.voiceChannelId;
        }
        return guild.voiceChannels[0]?.id ?? '';
    };

    const defaultGuildId = (() => {
        const recentGuildId = recentChannels.find((entry) =>
            guildsById.get(entry.guildId)?.voiceChannels.some(
                (voiceChannel) => voiceChannel.id === entry.channelId
            )
        )?.guildId;
        if (recentGuildId) return recentGuildId;
        if (playback.data?.guildId && guildsById.has(playback.data.guildId)) {
            return playback.data.guildId;
        }
        return guilds[0]?.id ?? '';
    })();

    const [selectedGuildId, setSelectedGuildId] = useState(defaultGuildId);
    const [selectedChannelId, setSelectedChannelId] = useState(() =>
        defaultGuildId ? defaultChannelForGuild(defaultGuildId) : ''
    );
    const [playError, setPlayError] = useState<string | null>(null);

    const effectiveGuildId = guildsById.has(selectedGuildId) ? selectedGuildId : defaultGuildId;
    const effectiveGuild = guildsById.get(effectiveGuildId);
    const effectiveGuildHasRoutes = Object.values(effectiveGuild?.voiceRoutes ?? {}).some(Boolean);
    const selectedChannelIsValid =
        effectiveGuild?.voiceChannels.some((voiceChannel) => voiceChannel.id === selectedChannelId) ?? false;
    const effectiveChannelId =
        selectedChannelId === 'auto' && effectiveGuildHasRoutes
            ? 'auto'
            : selectedChannelIsValid
              ? selectedChannelId
              : defaultChannelForGuild(effectiveGuildId);
    const isAutomatic = effectiveChannelId === 'auto';
    const effectiveChannel = effectiveGuild?.voiceChannels.find(
        (voiceChannel) => voiceChannel.id === effectiveChannelId
    );

    const recentAvailable = recentChannels
        .flatMap((entry) => {
            const guild = guildsById.get(entry.guildId);
            const voiceChannel = guild?.voiceChannels.find((candidate) => candidate.id === entry.channelId);
            return guild && voiceChannel ? [{ entry, guild, voiceChannel }] : [];
        })
        .slice(0, 3);

    const changeGuild = (guildId: string) => {
        setSelectedGuildId(guildId);
        setSelectedChannelId(defaultChannelForGuild(guildId));
        setPlayError(null);
    };

    const runPlay = () => {
        if (!effectiveGuild) return;
        const manualChannel = isAutomatic ? null : effectiveChannel;
        if (!isAutomatic && !manualChannel) return;
        const voiceChannelId = isAutomatic ? 'auto' : manualChannel?.id;
        if (!voiceChannelId) return;
        setPlayError(null);
        playIptv.mutate(
            {
                channelId: channel.id,
                guildId: effectiveGuild.id,
                voiceChannelId,
            },
            {
                onSuccess: (result) => {
                    if (!result.ok) {
                        setPlayError(result.message || 'Playback did not start.');
                        return;
                    }
                    if (manualChannel) {
                        const nextRecent = [
                            {
                                guildId: effectiveGuild.id,
                                guildName: effectiveGuild.name,
                                channelId: manualChannel.id,
                                channelName: manualChannel.name,
                            },
                            ...recentChannels.filter(
                                (entry) =>
                                    entry.guildId !== effectiveGuild.id ||
                                    entry.channelId !== manualChannel.id
                            ),
                        ].slice(0, 3);
                        updateRecentChannels.mutate(nextRecent);
                    }
                    toast({
                        title: `Playing ${channel.name}`,
                        description: manualChannel
                            ? `Started in ${manualChannel.name}`
                            : 'Automatic routing selected a voice channel',
                        tone: 'success',
                    });
                    onClose();
                },
                onError: (error) => setPlayError(errorMessage(error)),
            }
        );
    };

    const categories = splitCategories(programme.category);
    const isLive = programme.start <= now && programme.stop > now;

    return (
        <Dialog
            open
            onClose={onClose}
            title={programme.title}
            description={`${channel.name} · ${formatTimeRange(programme.start, programme.stop, timezone)}`}
            footer={
                <>
                    <button
                        type="button"
                        className={buttonStyles({ variant: 'secondary' })}
                        onClick={onClose}
                    >
                        Close
                    </button>
                    <Button
                        variant="primary"
                        onClick={runPlay}
                        loading={playIptv.isPending}
                        disabled={!effectiveGuild || (!isAutomatic && !effectiveChannel)}
                        icon={<Play size={14} aria-hidden="true" />}
                    >
                        Play in Discord
                    </Button>
                </>
            }
        >
            <div className="space-y-4">
                <ProgrammeArtwork
                    programme={programme}
                    alt={`${programme.title} artwork`}
                    className="h-44 w-full border border-border"
                />
                <div className="flex flex-wrap items-center gap-2">
                    {isLive ? (
                        <StatusPill tone="live" pulse>
                            On now
                        </StatusPill>
                    ) : null}
                    {categories.map((value) => (
                        <StatusPill key={value} tone="neutral" dot={false}>
                            {value}
                        </StatusPill>
                    ))}
                    <span className="inline-flex items-center gap-1 text-xs text-text-muted">
                        <Clock size={13} aria-hidden="true" />
                        {formatDuration(programme.stop - programme.start)}
                    </span>
                </div>
                <p className="text-sm leading-relaxed text-text-muted">
                    {programme.description || 'No description is listed for this programme.'}
                </p>
                <dl className="grid grid-cols-2 gap-3 border-t border-border pt-4 text-xs">
                    <div>
                        <dt className="text-text-muted">Starts</dt>
                        <dd className="mt-0.5 font-mono tabular-nums text-text">
                            {formatTime(programme.start, timezone)}
                        </dd>
                    </div>
                    <div>
                        <dt className="text-text-muted">Ends</dt>
                        <dd className="mt-0.5 font-mono tabular-nums text-text">
                            {formatTime(programme.stop, timezone)}
                        </dd>
                    </div>
                </dl>

                <div className="border-t border-border pt-4">
                    <h3 className="text-sm font-semibold text-text">Play in Discord</h3>
                    <p className="mt-1 text-xs leading-relaxed text-text-muted">
                        Choose a server and voice channel to start {channel.name} live.
                    </p>

                    {discord.isPending ? (
                        <div className="mt-3 space-y-2" aria-hidden="true">
                            <Skeleton className="h-11 w-full" />
                            <Skeleton className="h-11 w-full" />
                        </div>
                    ) : discord.isError ? (
                        <Notice tone="danger" title="Discord status unavailable" className="mt-3">
                            {errorMessage(discord.error)}
                        </Notice>
                    ) : guilds.length === 0 ? (
                        <Notice
                            tone="warn"
                            title="No voice channels available"
                            className="mt-3"
                            action={
                                <Link to="/discord" className={buttonStyles({ variant: 'secondary', size: 'sm' })}>
                                    Open Discord
                                </Link>
                            }
                        >
                            Add the bot to a server with at least one voice channel before starting playback.
                        </Notice>
                    ) : (
                        <div className="mt-3 space-y-3">
                            {recentAvailable.length > 0 ? (
                                <div>
                                    <p className="mb-1.5 text-xs font-medium text-text-muted">Recent</p>
                                    <div className="flex flex-wrap gap-1.5">
                                        {recentAvailable.map(({ entry, guild, voiceChannel }) => {
                                            const active =
                                                entry.guildId === effectiveGuildId &&
                                                entry.channelId === effectiveChannelId;
                                            return (
                                                <button
                                                    key={`${entry.guildId}:${entry.channelId}`}
                                                    type="button"
                                                    aria-pressed={active}
                                                    onClick={() => {
                                                        setSelectedGuildId(entry.guildId);
                                                        setSelectedChannelId(entry.channelId);
                                                        setPlayError(null);
                                                    }}
                                                    className={cn(
                                                        'oc-control inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3 text-xs font-medium transition-colors duration-200',
                                                        active
                                                            ? 'border-blurple/50 bg-blurple/15 text-text'
                                                            : 'border-border bg-raised text-text-muted hover:border-border-strong hover:text-text'
                                                    )}
                                                >
                                                    <span>{voiceChannel.name}</span>
                                                    <span className="text-[11px] text-text-faint">{guild.name}</span>
                                                </button>
                                            );
                                        })}
                                    </div>
                                </div>
                            ) : null}
                            <div className="grid gap-3 sm:grid-cols-2">
                                <Field label="Server" htmlFor={`guide-play-guild-${programme.id}`}>
                                    <Select
                                        id={`guide-play-guild-${programme.id}`}
                                        value={effectiveGuildId}
                                        onChange={(event) => changeGuild(event.target.value)}
                                    >
                                        {guilds.map((guild) => (
                                            <option key={guild.id} value={guild.id}>
                                                {guild.name}
                                            </option>
                                        ))}
                                    </Select>
                                </Field>
                                <Field label="Voice channel" htmlFor={`guide-play-voice-${programme.id}`}>
                                    <Select
                                        id={`guide-play-voice-${programme.id}`}
                                        value={effectiveChannelId}
                                        onChange={(event) => {
                                            setSelectedChannelId(event.target.value);
                                            setPlayError(null);
                                        }}
                                    >
                                        {effectiveGuildHasRoutes ? (
                                            <option value="auto">Automatic routing</option>
                                        ) : null}
                                        {(effectiveGuild?.voiceChannels ?? []).map((voiceChannel) => (
                                            <option
                                                key={`${effectiveGuild?.id ?? ''}:${voiceChannel.id}`}
                                                value={voiceChannel.id}
                                            >
                                                {voiceChannel.name}
                                            </option>
                                        ))}
                                    </Select>
                                </Field>
                            </div>
                            {effectiveGuildHasRoutes ? (
                                <p className="text-[11px] leading-relaxed text-text-muted">
                                    Automatic routing uses the voice routes configured for this server on the
                                    Discord page.
                                </p>
                            ) : null}
                        </div>
                    )}

                    {playError ? (
                        <Notice tone="danger" title="Playback did not start" className="mt-3">
                            {playError}
                        </Notice>
                    ) : null}
                </div>
            </div>
        </Dialog>
    );
}

export function GuidePanel() {
    const settings = useSettings();
    const timezone =
        settings.data?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    const todayKey = toDateKey(Date.now(), timezone);
    const [day, setDay] = useState(() => toDateKey(Date.now(), timezone));
    const previousTodayKey = useRef(todayKey);
    const [search, setSearch] = useState('');
    const deferredSearch = useDeferredValue(search);
    const [groupFilter, setGroupFilter] = useState('all');
    const [view, setView] = useState<'now' | 'timeline'>(() => {
        if (typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches) {
            return 'now';
        }
        return 'timeline';
    });
    const [selected, setSelected] = useState<{ programme: ProgrammeDto; channel: ChannelDto } | null>(
        null
    );
    const guide = useGuide(day, timezone);
    const now = useNow(30_000);
    const isToday = day === todayKey;
    const scrollRef = useRef<HTMLDivElement>(null);
    const autoScrolledKey = useRef<string | null>(null);

    useEffect(() => {
        if (previousTodayKey.current !== todayKey) {
            const previousToday = previousTodayKey.current;
            previousTodayKey.current = todayKey;
            setDay((current) => (current === previousToday ? todayKey : current));
        }
    }, [todayKey]);

    const fallbackBounds = useMemo(() => getDayBounds(day, timezone), [day, timezone]);
    const dayStart = guide.data?.dayStart ?? fallbackBounds.start;
    const dayEnd = guide.data?.dayEnd ?? fallbackBounds.end;
    const nowRatio = clamp((now - dayStart) / (dayEnd - dayStart), 0, 1);
    const hourSlots = useMemo(() => {
        const slots: { start: number; hours: number }[] = [];
        let cursor = dayStart;
        while (cursor < dayEnd && slots.length < 48) {
            const next = Math.min(cursor + HOUR_MS, dayEnd);
            slots.push({ start: cursor, hours: (next - cursor) / HOUR_MS });
            cursor = next;
        }
        return slots;
    }, [dayStart, dayEnd]);
    const hourColumns = useMemo(
        () => hourSlots.map((slot) => `minmax(0, ${slot.hours}fr)`).join(' '),
        [hourSlots]
    );
    const timelineHours = (dayEnd - dayStart) / HOUR_MS;
    const timelineHoursLabel = Number.isInteger(timelineHours)
        ? String(timelineHours)
        : timelineHours.toFixed(1);

    const programmesByChannel = useMemo(() => {
        const map = new Map<string, ProgrammeDto[]>();
        for (const programme of guide.data?.programmes ?? []) {
            const key = programmeKey(programme.sourceId, programme.channelTvgId);
            const list = map.get(key) ?? [];
            list.push(programme);
            map.set(key, list);
        }
        return map;
    }, [guide.data]);

    const channels = guide.data?.channels ?? [];
    const groups = useMemo(
        () =>
            [...new Set(channels.map((channel) => channel.group).filter((group): group is string => Boolean(group)))].sort(),
        [channels]
    );
    const hasUngrouped = channels.some((channel) => !channel.group);
    const normalizedSearch = deferredSearch.trim().toLowerCase();

    const filteredChannels = useMemo(() => {
        return channels.filter((channel) => {
            if (groupFilter !== 'all') {
                if (groupFilter === '__ungrouped__') {
                    if (channel.group) return false;
                } else if (channel.group !== groupFilter) {
                    return false;
                }
            }
            if (!normalizedSearch) return true;
            const channelText = `${channel.name} ${channel.group ?? ''} ${channel.tvgId ?? ''}`.toLowerCase();
            if (channelText.includes(normalizedSearch)) return true;
            const list = programmesByChannel.get(programmeKey(channel.sourceId, channel.tvgId)) ?? [];
            return list.some((programme) => programme.title.toLowerCase().includes(normalizedSearch));
        });
    }, [channels, groupFilter, normalizedSearch, programmesByChannel]);

    const dayLabel = (() => {
        if (isToday) return 'Today';
        if (day === shiftDateKey(todayKey, 1)) return 'Tomorrow';
        if (day === shiftDateKey(todayKey, -1)) return 'Yesterday';
        return formatDay(dayStart, timezone);
    })();

    const changeDay = (offset: number) => {
        setDay(shiftDateKey(day, offset));
        setSelected(null);
    };

    const clearFilters = () => {
        setSearch('');
        setGroupFilter('all');
    };

    const scrollToNow = (behavior: ScrollBehavior = 'smooth') => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const marker = scroller.querySelector<HTMLElement>('.oc-epg-now');
        if (!marker) return;
        const scrollerRect = scroller.getBoundingClientRect();
        const markerRect = marker.getBoundingClientRect();
        const stickyWidth = scroller.querySelector<HTMLElement>('.oc-epg-channel')?.getBoundingClientRect().width ?? 0;
        const visibleTimeWidth = Math.max(0, scroller.clientWidth - stickyWidth);
        const target =
            scroller.scrollLeft +
            (markerRect.left - scrollerRect.left) -
            stickyWidth -
            visibleTimeWidth / 2;
        scroller.scrollTo({ left: Math.max(0, target), behavior });
    };

    useEffect(() => {
        if (view !== 'timeline' || !isToday || !guide.data) return;
        const key = `${day}:${guide.data.dayStart}:${filteredChannels.length}`;
        if (autoScrolledKey.current === key) return;
        const frame = window.requestAnimationFrame(() => {
            scrollToNow('auto');
            autoScrolledKey.current = key;
        });
        return () => window.cancelAnimationFrame(frame);
    }, [view, isToday, day, guide.data, filteredChannels.length]);

    const hasGuide = (guide.data?.programmes.length ?? 0) > 0;
    const hasActiveFilters = search.trim().length > 0 || groupFilter !== 'all';

    return (
        <>
            <div className="space-y-4">
                <section className="space-y-3 rounded-[28px] border border-border/60 bg-surface px-3 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-3">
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
                                <p className="text-[11px] leading-4 text-text-muted">
                                    {formatDay(dayStart, timezone)}
                                </p>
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

                        <div className="flex flex-wrap items-center gap-2">
                            <div
                                role="group"
                                aria-label="Guide view"
                                className="inline-flex items-center gap-1 rounded-full border border-border/60 bg-bg/50 p-1"
                            >
                                {(
                                    [
                                        { value: 'now', label: 'Now & Next', icon: Clock },
                                        { value: 'timeline', label: 'Timeline', icon: List },
                                    ] as const
                                ).map(({ value, label, icon: Icon }) => {
                                    const active = view === value;
                                    return (
                                        <button
                                            key={value}
                                            type="button"
                                            aria-pressed={active}
                                            onClick={() => setView(value)}
                                            className={cn(
                                                'oc-control inline-flex min-h-9 items-center gap-1.5 rounded-full px-3 text-xs font-medium transition-[background-color,color,box-shadow] duration-200',
                                                active
                                                    ? 'bg-blurple/15 text-text ring-1 ring-inset ring-blurple/25'
                                                    : 'text-text-muted hover:bg-white/[0.05] hover:text-text'
                                            )}
                                        >
                                            <Icon size={13} aria-hidden="true" />
                                            {label}
                                        </button>
                                    );
                                })}
                            </div>
                            {view === 'timeline' && isToday && hasGuide ? (
                                <button
                                    type="button"
                                    onClick={() => scrollToNow('smooth')}
                                    className={cn(buttonStyles({ variant: 'secondary', size: 'sm' }))}
                                >
                                    <LocateFixed size={14} aria-hidden="true" />
                                    Jump to now
                                </button>
                            ) : null}
                            <StatusPill tone="live" dot>
                                {formatCount(filteredChannels.length)} visible
                            </StatusPill>
                            <span
                                className="inline-flex items-center gap-1 text-xs text-text-muted"
                                title={`Times are shown in ${timezone}`}
                            >
                                <Clock size={13} aria-hidden="true" className="text-text-faint" />
                                {timezone}
                            </span>
                        </div>
                    </div>

                    <div className="grid gap-3 border-t border-border/50 pt-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,12rem)_auto]">
                        <Field label="Search guide" htmlFor="guide-search">
                            <div className="relative">
                                <Search
                                    size={14}
                                    aria-hidden="true"
                                    className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-faint"
                                />
                                <Input
                                    id="guide-search"
                                    type="search"
                                    value={search}
                                    onChange={(event) => setSearch(event.target.value)}
                                    placeholder="Channel or programme title"
                                    className="pl-8"
                                />
                            </div>
                        </Field>
                        <Field label="Group" htmlFor="guide-group">
                            <Select
                                id="guide-group"
                                value={groupFilter}
                                onChange={(event) => setGroupFilter(event.target.value)}
                            >
                                <option value="all">All groups</option>
                                {groups.map((group) => (
                                    <option key={group} value={group}>
                                        {group}
                                    </option>
                                ))}
                                {hasUngrouped ? <option value="__ungrouped__">Ungrouped</option> : null}
                            </Select>
                        </Field>
                        <div className="flex items-end">
                            <button
                                type="button"
                                onClick={clearFilters}
                                disabled={!hasActiveFilters}
                                className={cn(
                                    'oc-control inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 text-xs font-medium text-text-muted transition-colors duration-200 hover:bg-white/[0.05] hover:text-text disabled:opacity-40',
                                    !hasActiveFilters && 'pointer-events-none'
                                )}
                            >
                                <X size={13} aria-hidden="true" />
                                Clear
                            </button>
                        </div>
                    </div>
                </section>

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
                ) : !hasGuide ? (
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
                ) : filteredChannels.length === 0 ? (
                    <section className="rounded-[28px] border border-border/60 bg-surface">
                        <EmptyState
                            icon={Search}
                            title="No channels match these filters"
                            description="Try a different channel, programme title, or group."
                            action={
                                <button
                                    type="button"
                                    className={buttonStyles({ variant: 'secondary', size: 'sm' })}
                                    onClick={clearFilters}
                                >
                                    Clear filters
                                </button>
                            }
                        />
                    </section>
                ) : view === 'now' ? (
                    <section className="overflow-hidden rounded-[28px] border border-border/60 bg-surface">
                        <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
                            <h2 className="text-sm font-semibold text-text">Now and next</h2>
                            <span className="text-[11px] text-text-muted">
                                {formatCount(filteredChannels.length)} channels
                            </span>
                        </div>
                        <ul className="divide-y divide-border">
                            {filteredChannels.map((channel) => {
                                const programmes =
                                    programmesByChannel.get(programmeKey(channel.sourceId, channel.tvgId)) ??
                                    [];
                                const referenceTimestamp = isToday ? now : dayStart;
                                const current = programmeAt(programmes, referenceTimestamp);
                                const next = programmeAfter(programmes, current, referenceTimestamp);
                                return (
                                    <li key={channel.id} className="px-4 py-3">
                                        <div className="flex items-center gap-2.5">
                                            <ChannelLogo channel={channel} />
                                            <div className="min-w-0 flex-1">
                                                <p className="truncate text-sm font-medium text-text">
                                                    {channel.name}
                                                </p>
                                                <p className="truncate text-[11px] text-text-muted">
                                                    {channel.group ?? 'Ungrouped'}
                                                    {channel.sourceName ? ` · ${channel.sourceName}` : ''}
                                                </p>
                                            </div>
                                        </div>
                                        {current ? (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    setSelected({
                                                        programme: current,
                                                        channel,
                                                    })
                                                }
                                                className="mt-2.5 flex w-full items-center gap-2 rounded-md border border-border bg-raised px-2.5 py-2 text-left hover:border-border-strong"
                                            >
                                                <StatusPill tone="live" pulse={isToday} dot>
                                                    {isToday ? 'Now' : 'First'}
                                                </StatusPill>
                                                <ProgrammeArtwork
                                                    programme={current}
                                                    className="h-9 w-12 shrink-0"
                                                />
                                                <span className="min-w-0 flex-1">
                                                    <span className="block truncate text-xs font-medium text-text">
                                                        {current.title}
                                                    </span>
                                                    <span className="block text-[11px] text-text-muted">
                                                        {formatTimeRange(current.start, current.stop, timezone)}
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
                                                {isToday
                                                    ? 'No programme airing right now'
                                                    : 'No programme found for this day'}
                                            </p>
                                        )}
                                        {next ? (
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    setSelected({
                                                        programme: next,
                                                        channel,
                                                    })
                                                }
                                                className="oc-control mt-1.5 flex w-full items-center gap-2 rounded-md px-2.5 py-1 text-left transition-colors duration-200 hover:bg-white/[0.04]"
                                            >
                                                <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.08em] text-text-muted">
                                                    Next
                                                </span>
                                                <span className="min-w-0 flex-1 truncate text-xs text-text-muted">
                                                    {next.title}
                                                </span>
                                                <span className="shrink-0 font-mono text-[11px] text-text-faint">
                                                    {formatTime(next.start, timezone)}
                                                </span>
                                                <ChevronRight
                                                    size={13}
                                                    aria-hidden="true"
                                                    className="shrink-0 text-text-faint"
                                                />
                                            </button>
                                        ) : null}
                                    </li>
                                );
                            })}
                        </ul>
                    </section>
                ) : (
                    <section className="overflow-hidden rounded-[28px] border border-border/60 bg-surface">
                        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
                            <div className="flex items-center gap-2">
                                <h2 className="text-sm font-semibold text-text">Timeline</h2>
                                <span className="text-[11px] text-text-muted">
                                    {formatCount(filteredChannels.length)} channels · {timelineHoursLabel} hours
                                </span>
                            </div>
                            <span className="inline-flex items-center gap-1 text-[11px] text-text-muted">
                                <Info size={13} aria-hidden="true" className="text-text-faint" />
                                Scroll sideways for the full day. Select a programme for details.
                            </span>
                        </div>

                        <div ref={scrollRef} className="oc-epg-scroll">
                            <div className="oc-epg-scroller relative">
                                <div className="oc-epg-head grid grid-cols-[10rem_minmax(0,1fr)]">
                                    <div className="oc-epg-channel flex h-10 items-center px-3 text-[11px] font-semibold uppercase tracking-[0.07em] text-text-muted">
                                        Channel
                                    </div>
                                    <div className="relative h-10">
                                        <div
                                            className="grid h-full"
                                            style={{ gridTemplateColumns: hourColumns }}
                                        >
                                            {hourSlots.map((slot) => (
                                                <div
                                                    key={slot.start}
                                                    className="border-l border-border/60 pl-1.5 pt-2 font-mono text-[11px] tabular-nums text-text-faint first:border-l-0"
                                                >
                                                    {formatTime(slot.start, timezone)}
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                </div>

                                {filteredChannels.map((channel) => {
                                    const programmes =
                                        programmesByChannel.get(programmeKey(channel.sourceId, channel.tvgId)) ??
                                        [];
                                    return (
                                        <div
                                            key={channel.id}
                                            className="grid grid-cols-[10rem_minmax(0,1fr)] border-t border-border"
                                        >
                                            <div className="oc-epg-channel flex h-14 items-center gap-2.5 px-3">
                                                <ChannelLogo channel={channel} />
                                                <div className="min-w-0">
                                                    <p className="truncate text-xs font-medium text-text">
                                                        {channel.name}
                                                    </p>
                                                    <p className="truncate text-[11px] text-text-muted">
                                                        {channel.group ?? 'Ungrouped'}
                                                    </p>
                                                </div>
                                            </div>
                                            <div className="relative h-14">
                                                <div
                                                    className="pointer-events-none absolute inset-0 grid"
                                                    style={{ gridTemplateColumns: hourColumns }}
                                                >
                                                    {hourSlots.map((slot) => (
                                                        <div
                                                            key={slot.start}
                                                            className="border-l border-border/40 first:border-l-0"
                                                        />
                                                    ))}
                                                </div>
                                                {programmes.map((programme) => {
                                                    const visibleStart = Math.max(
                                                        programme.start,
                                                        dayStart
                                                    );
                                                    const visibleEnd = Math.min(programme.stop, dayEnd);
                                                    if (visibleEnd <= visibleStart) return null;
                                                    const left =
                                                        ((visibleStart - dayStart) /
                                                            (dayEnd - dayStart)) *
                                                        100;
                                                    const width =
                                                        ((visibleEnd - visibleStart) /
                                                            (dayEnd - dayStart)) *
                                                        100;
                                                    const active =
                                                        isToday &&
                                                        programme.start <= now &&
                                                        programme.stop > now;
                                                    const short =
                                                        visibleEnd - visibleStart <= 30 * MINUTE_MS;
                                                    const categories = splitCategories(
                                                        programme.category
                                                    );
                                                    const matchesSearch =
                                                        normalizedSearch.length > 0 &&
                                                        programme.title
                                                            .toLowerCase()
                                                            .includes(normalizedSearch);
                                                    return (
                                                        <button
                                                            key={programme.id}
                                                            type="button"
                                                            title={`${programme.title}, ${formatTimeRange(
                                                                programme.start,
                                                                programme.stop,
                                                                timezone
                                                            )}${
                                                                programme.category
                                                                    ? ` · ${programme.category}`
                                                                    : ''
                                                            }`}
                                                            onClick={() =>
                                                                setSelected({
                                                                    programme,
                                                                    channel,
                                                                })
                                                            }
                                                            className={cn(
                                                                'oc-epg-programme flex items-center gap-1.5',
                                                                matchesSearch &&
                                                                    'ring-1 ring-blurple/50'
                                                            )}
                                                            data-current={active ? 'true' : undefined}
                                                            style={{
                                                                left: `${left}%`,
                                                                width: `calc(${width}% - 2px)`,
                                                            }}
                                                        >
                                                            {short ? null : (
                                                                <ProgrammeArtwork
                                                                    programme={programme}
                                                                    className="h-9 w-12 shrink-0"
                                                                />
                                                            )}
                                                            <span className="min-w-0 flex-1">
                                                                <span className="block truncate font-medium">
                                                                    {programme.title}
                                                                </span>
                                                                {short ? null : (
                                                                    <span className="flex min-w-0 items-center gap-1.5">
                                                                        <span className="block truncate font-mono text-[11px] tabular-nums text-text-muted">
                                                                            {formatTimeRange(
                                                                                programme.start,
                                                                                programme.stop,
                                                                                timezone
                                                                            )}
                                                                        </span>
                                                                        {categories[0] ? (
                                                                            <span className="hidden truncate rounded bg-white/[0.06] px-1 text-[10px] leading-4 text-text-muted xl:inline">
                                                                                {categories[0]}
                                                                            </span>
                                                                        ) : null}
                                                                    </span>
                                                                )}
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
                                        className="pointer-events-none absolute bottom-0 left-40 right-0 top-10 z-[5]"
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
                )}
            </div>

            {selected ? (
                <ProgrammeDialog
                    selection={selected}
                    timezone={timezone}
                    now={now}
                    onClose={() => setSelected(null)}
                />
            ) : null}
        </>
    );
}
