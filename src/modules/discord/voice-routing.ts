/** Resolve an IPTV channel or programme label to its configured routing category. */
export function classifyPlaybackCategory(group: string | null, title: string | null): string {
    const value = `${group ?? ''} ${title ?? ''}`.toLowerCase();
    const categories: Array<[RegExp, string]> = [
        [/\bncaaf\b|\bcollege football\b/, 'NCAAF'],
        [/\bncaab\b|\bcollege basketball\b/, 'NCAAB'],
        [/\bwnba\b/, 'WNBA'],
        [/\batp\b/, 'ATP'],
        [/\bwta\b/, 'WTA'],
        [/\bnfl\b|american football/, 'NFL'],
        [/\bnba\b|basketball/, 'NBA'],
        [/\bnhl\b|hockey/, 'NHL'],
        [/\bmlb\b|baseball/, 'MLB'],
        [/\bepl\b|premier league|soccer|football league/, 'EPL'],
        [/\btennis\b/, 'Tennis'],
        [/\bgolf\b|\bcricket\b|\brugby\b|\bmma\b|\bmotorsport\b/, 'Other Sports'],
    ];
    return categories.find(([pattern]) => pattern.test(value))?.[1] ?? 'Live Stream';
}
