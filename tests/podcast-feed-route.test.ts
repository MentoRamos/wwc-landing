import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The feed route end to end: the real `listPodcastRows` and
 * `podcastObjectSizes` run against fake Supabase clients, so this checks the
 * wiring the pure suite (`podcast.core.test.ts`) cannot see: that the route
 * hands the real object size to the enclosure, signs the feed with the owner
 * alias, and answers 503 (never an empty 200) when the episodes are missing.
 */
type Row = {
  slug: string;
  title: string;
  dek: string;
  published_at: string;
  audio_path: string | null;
  audio_seconds: number | null;
  podcast_refs: string[] | null;
};
type StorageObject = { name: string; metadata: { size?: number } | null };

const db: { rows: Row[]; error: { code: string } | null } = { rows: [], error: null };
const storage: {
  objects: StorageObject[];
  error: { message: string } | null;
  throws: boolean;
} = { objects: [], error: null, throws: false };

vi.mock('@/lib/supabase/public', () => ({
  publicClient: () => {
    const query = {
      select: () => query,
      not: () => query,
      order: () => query,
      limit: async () => (db.error ? { data: null, error: db.error } : { data: db.rows, error: null }),
    };
    return { from: () => query };
  },
}));

vi.mock('@/lib/supabase/admin', () => ({
  adminClient: () => {
    // What adminClient() does without SUPABASE_SERVICE_ROLE_KEY.
    if (storage.throws) throw new Error('missing service role key');
    return {
      storage: {
        from: () => ({
          list: async () => (storage.error ? { data: null, error: storage.error } : { data: storage.objects, error: null }),
        }),
      },
    };
  },
}));

const { GET } = await import('@/app/(site)/circle/podcast/rss.xml/route');

const SUPABASE = 'https://projeto.supabase.co';
const SITE = 'https://kauaramos.com';
const OWNER_ALIAS = 'podcast@kauaramos.com';

const row = (slug: string, overrides: Partial<Row> = {}): Row => ({
  slug,
  title: `Episódio ${slug}`,
  dek: 'Resumo do episódio.',
  published_at: '2026-12-01T10:00:00Z',
  audio_path: `${slug}-abc123.mp3`,
  audio_seconds: 600,
  podcast_refs: null,
  ...overrides,
});

/** The `length` attribute of the enclosure whose url ends in `path`. */
function enclosureLength(xml: string, path: string): string | undefined {
  const tag = [...xml.matchAll(/<enclosure [^>]*\/>/g)].map((m) => m[0]).find((t) => t.includes(`/${path}"`));
  return tag?.match(/length="(\d+)"/)?.[1];
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key');
  vi.stubEnv('NEXT_PUBLIC_SITE_URL', SITE);
  vi.stubEnv('PODCAST_OWNER_EMAIL', '');
  db.rows = [row('sono-profundo')];
  db.error = null;
  storage.objects = [{ name: 'sono-profundo-abc123.mp3', metadata: { size: 4964639 } }];
  storage.error = null;
  storage.throws = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('/circle/podcast/rss.xml: enclosure length is the file size', () => {
  it('uses the size the bucket reports for that object, not the 64 kbps estimate', async () => {
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/rss+xml; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300, stale-while-revalidate=3600');

    const xml = await response.text();
    expect(xml).toContain(
      `<enclosure url="${SUPABASE}/storage/v1/object/public/article-audio/sono-profundo-abc123.mp3" length="4964639" type="audio/mpeg" />`,
    );
    expect(xml).not.toContain('length="4800000"'); // 600 s × 8000 B/s
  });

  it('matches each size to its own episode by object name', async () => {
    db.rows = [row('sono-profundo'), row('creatina', { published_at: '2026-11-20T10:00:00Z', audio_seconds: 300 })];
    storage.objects = [
      { name: 'creatina-abc123.mp3', metadata: { size: 2400001 } },
      { name: 'sono-profundo-abc123.mp3', metadata: { size: 4964639 } },
      { name: 'outro-artigo.mp3', metadata: { size: 999 } },
    ];
    const xml = await (await GET()).text();
    expect(enclosureLength(xml, 'sono-profundo-abc123.mp3')).toBe('4964639');
    expect(enclosureLength(xml, 'creatina-abc123.mp3')).toBe('2400001');
    expect(xml).not.toContain('length="999"');
  });

  it('falls back to the estimate, never zero, when the object has no size or is missing', async () => {
    db.rows = [row('sono-profundo'), row('creatina', { audio_seconds: 300 })];
    storage.objects = [{ name: 'sono-profundo-abc123.mp3', metadata: { size: 0 } }];
    const xml = await (await GET()).text();
    expect(enclosureLength(xml, 'sono-profundo-abc123.mp3')).toBe('4800000');
    expect(enclosureLength(xml, 'creatina-abc123.mp3')).toBe('2400000');
    expect(xml).not.toMatch(/length="0"/);
  });

  it('keeps the feed up with the estimate when the bucket listing fails', async () => {
    storage.error = { message: 'storage down' };
    const response = await GET();
    expect(response.status).toBe(200);
    expect(enclosureLength(await response.text(), 'sono-profundo-abc123.mp3')).toBe('4800000');
  });

  it('keeps the feed up with the estimate when the service key is missing', async () => {
    storage.throws = true;
    const response = await GET();
    expect(response.status).toBe(200);
    expect(enclosureLength(await response.text(), 'sono-profundo-abc123.mp3')).toBe('4800000');
  });
});

describe('/circle/podcast/rss.xml: the owner is the alias', () => {
  it('signs the feed with the alias when PODCAST_OWNER_EMAIL is not set', async () => {
    const xml = await (await GET()).text();
    expect(xml).toContain(`<itunes:email>${OWNER_ALIAS}</itunes:email>`);
    expect(xml).toContain(`<podcast:locked owner="${OWNER_ALIAS}">yes</podcast:locked>`);
  });

  it('a blank PODCAST_OWNER_EMAIL still falls back to the alias', async () => {
    vi.stubEnv('PODCAST_OWNER_EMAIL', '   ');
    expect(await (await GET()).text()).toContain(`<itunes:email>${OWNER_ALIAS}</itunes:email>`);
  });

  it('the alias is the only e-mail address anywhere in the public feed', async () => {
    const xml = await (await GET()).text();
    const emails = new Set(xml.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? []);
    expect([...emails]).toEqual([OWNER_ALIAS]);
  });

  it('PODCAST_OWNER_EMAIL wins when set, so the owner can change without a deploy', async () => {
    vi.stubEnv('PODCAST_OWNER_EMAIL', 'spotify@kauaramos.com');
    const xml = await (await GET()).text();
    expect(xml).toContain('<itunes:email>spotify@kauaramos.com</itunes:email>');
    expect(xml).not.toContain(OWNER_ALIAS);
  });
});

describe('/circle/podcast/rss.xml: 503, never an empty 200', () => {
  const expectUnavailable = (response: Response) => {
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('600');
    expect(response.headers.get('cache-control')).toBe('no-store');
  };

  it('answers 503 when the episode query fails', async () => {
    db.error = { code: '57014' };
    expectUnavailable(await GET());
  });

  it('answers 503 when no episode has an MP3 yet', async () => {
    db.rows = [row('sono-profundo', { audio_path: 'sono-profundo-abc123.ogg' })];
    expectUnavailable(await GET());
  });
});
