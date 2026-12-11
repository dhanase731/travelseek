import { closeScriptDb, scriptDb, scriptSql, startJobRun } from './db';
import { metresToKm, secondsToMinutes } from '../lib/geo';

type MatrixPlace = { id: string; slug: string; lon: number; lat: number };
type MatrixTown = { id: string; slug: string; lon: number; lat: number };
type MatrixPoint = { id: string; lon: number; lat: number };

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const placeFilter = args.find((arg) => arg.startsWith('--place='))?.split('=')[1] ?? null;
const townFilter = args.find((arg) => arg.startsWith('--town='))?.split('=')[1] ?? null;

const ORS_URL =
  process.env.ORS_MATRIX_URL ?? 'https://api.heigit.org/openrouteservice/v2/matrix/driving-car';
const ORS_KEY = process.env.ORS_API_KEY ?? '';

const SOURCE_CHUNK = 20;
const DESTINATION_CHUNK = 25;
const CALL_GAP_MS = 1500;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const chunk = <T>(values: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    out.push(values.slice(index, index + size));
  }
  return out;
};

type OrsResponse = {
  distances?: Array<Array<number | null>>;
  durations?: Array<Array<number | null>>;
  error?: { message?: string } | string;
};

const callOrs = async (
  sources: MatrixPoint[],
  destinations: MatrixPoint[],
): Promise<OrsResponse> => {
  const locations = [...sources, ...destinations].map((point) => [point.lon, point.lat]);
  const body = {
    locations,
    sources: sources.map((_, index) => index),
    destinations: destinations.map((_, index) => sources.length + index),
    metrics: ['distance', 'duration'],
    units: 'm',
  };

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await fetch(ORS_URL, {
      method: 'POST',
      headers: {
        Authorization: ORS_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after') ?? '5');
      const waitMs = (Number.isFinite(retryAfter) ? retryAfter : 5) * 1000;
      console.warn(`ORS rate limited; waiting ${waitMs} ms`);
      await sleep(waitMs);
      continue;
    }

    const payload = (await response.json()) as OrsResponse;
    if (!response.ok) {
      const message =
        typeof payload.error === 'string'
          ? payload.error
          : payload.error?.message ?? `HTTP ${response.status}`;
      throw new Error(`ORS matrix failed: ${message}`);
    }
    return payload;
  }

  throw new Error('ORS matrix failed after 3 rate-limited attempts');
};

const upsertPair = async (
  placeSlug: string,
  townSlug: string,
  roadKm: number,
  driveMinutes: number,
): Promise<void> => {
  await scriptSql`
    INSERT INTO place_town (
      place_id, town_id, road_km, drive_minutes, engine, computed_at
    )
    SELECT p.id, t.id, ${roadKm}, ${driveMinutes}, 'ors-driving-car-v2', now()
    FROM place p, town t
    WHERE p.slug = ${placeSlug}
      AND t.slug = ${townSlug}
    ON CONFLICT (place_id, town_id) DO UPDATE SET
      road_km = EXCLUDED.road_km,
      drive_minutes = EXCLUDED.drive_minutes,
      engine = EXCLUDED.engine,
      computed_at = now()
  `;
};

const main = async (): Promise<void> => {
  const places = await scriptSql<MatrixPlace[]>`
    SELECT
      p.id,
      p.slug,
      ST_X(p.access_point::geometry) AS lon,
      ST_Y(p.access_point::geometry) AS lat
    FROM public_place p
    WHERE (${placeFilter}::text IS NULL OR p.slug = ${placeFilter})
    ORDER BY p.slug
    LIMIT 200
  `;

  const towns = await scriptSql<MatrixTown[]>`
    SELECT
      t.id,
      t.slug,
      ST_X(t.location::geometry) AS lon,
      ST_Y(t.location::geometry) AS lat
    FROM town t
    WHERE t.stay_count >= 3
      AND t.services @> ARRAY['FUEL']::text[]
      AND t.road_in IN ('PAVED', 'GHAT')
      AND t.last_verified_at >= current_date - 180
      AND (${townFilter}::text IS NULL OR t.slug = ${townFilter})
    ORDER BY t.slug
    LIMIT 100
  `;

  if (places.length === 0) throw new Error('No publishable places matched the filters.');
  if (towns.length === 0) throw new Error('No eligible towns matched the filters.');

  const sourceChunks = chunk(places, SOURCE_CHUNK);
  const destinationChunks = chunk(towns, DESTINATION_CHUNK);
  const calls = sourceChunks.length * destinationChunks.length;
  const pairs = places.length * towns.length;

  console.log(
    `${places.length} place(s) × ${towns.length} town(s) = ${pairs} pair(s) ` +
      `in ${calls} ORS call(s).`,
  );

  if (dryRun) {
    for (const sourceChunk of sourceChunks) {
      for (const destinationChunk of destinationChunks) {
        console.log(
          `  ${sourceChunk.map((place) => place.slug).join(', ')} → ` +
            destinationChunk.map((town) => town.slug).join(', '),
        );
      }
    }
    console.log('Dry run: no ORS calls were made.');
    return;
  }

  if (!ORS_KEY) throw new Error('ORS_API_KEY is required (or use --dry-run).');

  const job = await startJobRun('compute-matrix');
  let written = 0;
  let errors = 0;
  let callsMade = 0;

  try {
    for (const sourceChunk of sourceChunks) {
      for (const destinationChunk of destinationChunks) {
        if (callsMade > 0) await sleep(CALL_GAP_MS);
        const response = await callOrs(sourceChunk, destinationChunk);
        callsMade += 1;

        for (let sourceIndex = 0; sourceIndex < sourceChunk.length; sourceIndex += 1) {
          for (
            let destinationIndex = 0;
            destinationIndex < destinationChunk.length;
            destinationIndex += 1
          ) {
            const meters = response.distances?.[sourceIndex]?.[destinationIndex];
            const seconds = response.durations?.[sourceIndex]?.[destinationIndex];
            if (meters == null || seconds == null) continue;

            const place = sourceChunk[sourceIndex]!;
            const town = destinationChunk[destinationIndex]!;
            try {
              await upsertPair(
                place.slug,
                town.slug,
                metresToKm(meters),
                secondsToMinutes(seconds),
              );
              written += 1;
            } catch (error) {
              errors += 1;
              console.error(
                `pair ${place.slug} → ${town.slug}: ` +
                  (error instanceof Error ? error.message : String(error)),
              );
            }
          }
        }
      }
    }

    await job.finish({
      places: places.length,
      towns: towns.length,
      pairs,
      calls: callsMade,
      written,
      errors,
    });
    console.log(`wrote ${written} place_town row(s); ${errors} error(s).`);
    if (errors > 0) process.exitCode = 1;
  } catch (error) {
    await job.fail(error);
    throw error;
  }
};

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeScriptDb();
  });
