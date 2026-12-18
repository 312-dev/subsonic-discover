/**
 * `subsonic-discover classify`: which genre bucket a record lands in and why, in plain text.
 * It runs the same scoring as a refresh (`decideBucket`), so a definition can be checked
 * without waiting for one.
 */
import type { GenrePlaylistSpec } from './build.ts';
import { bucketVotes, decideBucket, type Tag, type TagScopes, type YearEvidence } from './genre.ts';
import type { Vocabulary } from './vocabulary.ts';

const SCOPES = [
  ['recording', 'recording', 3],
  ['release_group', 'release group', 2],
  ['artist', 'artist', 1],
] as const;

/**
 * Reads tags written as `recording: pop 5, soft rock 2; artist: rock 3`. A tag's count is its
 * last word when that is a number (1 otherwise). Every tag given this way counts as a
 * curated genre.
 */
export function parseTagArgument(text: string): TagScopes {
  const scopes: TagScopes = {};
  for (const part of text.split(';')) {
    if (!part.trim()) {
      continue;
    }
    const colon = part.indexOf(':');
    const scopeName = colon >= 0 ? part.slice(0, colon).trim().toLowerCase() : 'recording';
    const scope = SCOPES.find(([key, label]) => key === scopeName || label === scopeName)?.[0];
    if (!scope) {
      throw new Error(`"${scopeName}" is not a scope: use recording, release group or artist`);
    }
    const tags: Tag[] = (colon >= 0 ? part.slice(colon + 1) : part)
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry) => {
        const match = /^(.*\S)\s+(\d+)$/.exec(entry);
        return {
          tag: (match ? match[1] : entry) as string,
          count: match ? Number(match[2]) : 1,
          genre_mbid: 'given',
        };
      });
    scopes[scope] = [...(scopes[scope] ?? []), ...tags];
  }
  return scopes;
}

/** The explanation, line by line, as `classify` prints it. */
export function explainBucket(
  tags: TagScopes,
  year: YearEvidence | number | null,
  vocabulary: Vocabulary,
  playlists: GenrePlaylistSpec[],
): string {
  const lines: string[] = ['tags'];
  for (const [key, label] of SCOPES) {
    const curated = (tags[key] ?? []).filter((tag) => tag.genre_mbid);
    const described = curated.map((tag) => {
      const definition = vocabulary.definitionFor(tag.tag);
      const where = !definition
        ? 'no definition'
        : definition.broadTag === tag.tag.trim().toLowerCase()
          ? `${definition.name}, sides with a child`
          : definition.name;
      return `${tag.tag} ${tag.count} (${where})`;
    });
    lines.push(`  ${label.padEnd(14)}${described.join(', ') || '(none)'}`);
  }
  lines.push(`year ${describeYear(year)}`);
  const decision = decideBucket(tags, null, year, vocabulary);
  const own = bucketVotes(tags, vocabulary, false);
  const ownVote = (name: string) => own.get(name)?.score ?? 0;
  const used = typeof year === 'number' ? year : (year?.confirmed ?? year?.bound ?? null);
  lines.push('votes (strongest tag per scope; recording x3, release group x2, artist x1)');
  const ranked = [...decision.votes].sort(
    (a, b) => b[1].score - a[1].score || b[1].sum - a[1].sum || a[0].localeCompare(b[0]),
  );
  const width = Math.max(0, ...ranked.map(([name]) => name.length)) + 2;
  for (const [name, vote] of ranked) {
    lines.push(`  ${name.padEnd(width)}${String(vote.score).padStart(4)}  (sum ${vote.sum})`);
  }
  if (ranked.length === 0) {
    lines.push('  (none)');
  }
  lines.push(`leader ${decision.leader ?? 'none'}`);
  if (decision.claimedBy) {
    const claim = vocabulary
      .byName(decision.claimedBy)
      ?.claims?.find((c) => c.from.toLowerCase() === decision.leader?.toLowerCase());
    const when = [
      claim?.yearBefore !== undefined ? `year ${used} is before ${claim.yearBefore}` : '',
      claim?.yearFrom !== undefined ? `year ${used} is ${claim.yearFrom} or later` : '',
      claim?.whenTagged === 'self'
        ? `its own ${decision.claimedBy} vote ${ownVote(decision.claimedBy)} is ${share(
            ownVote(decision.claimedBy),
            decision.votes.get(decision.leader ?? '')?.score ?? 0,
          )} of ${decision.leader}'s, at least ${percent(claim.minShare ?? 0)}`
        : '',
    ].filter(Boolean);
    lines.push(`claimed by ${decision.claimedBy} (from ${decision.leader}: ${when.join(' and ')})`);
  }
  for (const short of decision.shortShares) {
    lines.push(
      `not claimed by ${short.claimer}: its own vote ${short.own} is ${share(short.own, short.leader)} of ${decision.leader}'s ${short.leader}, under the ${percent(short.minShare)} a claim needs (a bare parent tag siding with it does not count)`,
    );
  }
  for (const name of decision.uncertainClaims) {
    lines.push(
      `year uncertain: ${name}'s claim on ${decision.leader} needs the first-release year, so it is not applied`,
    );
  }
  lines.push(`bucket ${decision.bucket ?? 'none'}`);
  const bucket = decision.bucket;
  const named = playlists.filter(
    (spec): spec is Extract<GenrePlaylistSpec, { kind: 'genre' }> =>
      spec.kind === 'genre' && bucket !== null && spec.genres.includes(bucket),
  );
  const fits = named.map((spec) => {
    const range = spec.years;
    const outside =
      range &&
      (used === null ||
        (range.from !== null && used < range.from) ||
        (range.to !== null && used > range.to));
    return `${spec.name} (${spec.id})${outside ? ', but outside its years' : ''}`;
  });
  const auto = playlists.find((spec) => spec.kind === 'auto');
  if (bucket && fits.length === 0 && auto) {
    fits.push(`Discover: ${bucket}, when ${bucket} is among your top ${auto.count} genres`);
  }
  lines.push(`playlists ${fits.join('; ') || 'none'}`);
  return `${lines.join('\n')}\n`;
}

function describeYear(year: YearEvidence | number | null): string {
  if (typeof year === 'number') {
    return `${year} (given)`;
  }
  if (year?.confirmed != null) {
    return `${year.confirmed} (${year.source})`;
  }
  if (year?.bound != null) {
    return `${year.bound} at most (${year.source}; it may be a reissue's)`;
  }
  return 'unknown';
}

const percent = (fraction: number) => `${Math.round(fraction * 100)}%`;
const share = (part: number, whole: number) => (whole > 0 ? percent(part / whole) : 'none');
