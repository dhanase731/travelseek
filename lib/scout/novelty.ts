// @ts-nocheck
/**
 * Novelty Detection - Check documentation gap for candidates
 * Uses Geoapify Places, OSM, Wikidata, Wikipedia to measure documentation density
 */

import { db } from '@/db/client';
import { candidate, place } from '@/db/schema';
import { sql, and, eq } from 'drizzle-orm';

interface DocumentationCheck {
  googlePresent: boolean;
  reviews: number;
  photos: number;
  osmPresent: boolean;
  wikidata: boolean;
  wikipedia: boolean;
}

interface NoveltyResult {
  candidateId: string;
  novelty: 'NEW_TO_CORPUS' | 'KNOWN_LOW_DOC' | 'KNOWN';
  documentation: DocumentationCheck;
  documentationScore: number;
}

/**
 * Check novelty for all clustered candidates
 */
export async function checkNovelty(batchSize: number = 20): Promise<{ processed: number; updated: number }> {
  const candidates = await db
    .select()
    .from(candidate)
    .where(sql`${candidate.status} IN ('NEW', 'TRIAGED') AND ${candidate.novelty} IS NULL`)
    .limit(batchSize);
  
  let updated = 0;
  
  for (const cand of candidates) {
    try {
      const result = await assessNovelty(cand);
      
      await db
        .update(candidate)
        .set({
          novelty: result.novelty,
          documentationCheck: result.documentation,
          documentation: result.documentationScore.toFixed(3),
        })
        .where(eq(candidate.id, cand.id));
      
      updated++;
    } catch (error) {
      console.error(`Novelty check failed for ${cand.id}:`, error);
    }
  }
  
  return { processed: candidates.length, updated };
}

/**
 * Assess novelty for a single candidate
 */
async function assessNovelty(cand: any): Promise<NoveltyResult> {
  // Check the place provider (Geoapify)
  const placeCheck = await checkPlaceProvider(cand);
  
  // Check OSM
  const osmCheck = await checkOSM(cand);
  
  // Check Wikidata
  const wikidataCheck = await checkWikidata(cand);
  
  // Check Wikipedia
  const wikipediaCheck = await checkWikipedia(cand);
  
  // Check internal corpus
  const internalCheck = await checkInternalCorpus(cand);
  
  const documentation: DocumentationCheck = {
    googlePresent: placeCheck.present,
    reviews: placeCheck.reviews,
    photos: placeCheck.photos,
    osmPresent: osmCheck,
    wikidata: wikidataCheck,
    wikipedia: wikipediaCheck,
  };
  
  // Calculate documentation score (0-10 scale)
  // log1p(reviews) + log1p(photos) + log1p(articles) + log1p(osm) + log1p(wikidata + wikipedia)
  const docScore = 
    Math.log1p(placeCheck.reviews) +
    Math.log1p(placeCheck.photos) +
    Math.log1p(internalCheck.articles) +
    (osmCheck ? Math.log1p(1) : 0) +
    (wikidataCheck || wikipediaCheck ? Math.log1p(1) : 0);
  
  // Classify novelty
  let novelty: 'NEW_TO_CORPUS' | 'KNOWN_LOW_DOC' | 'KNOWN';
  
  if (!placeCheck.present && !osmCheck && !wikidataCheck && !wikipediaCheck && !internalCheck.present) {
    novelty = 'NEW_TO_CORPUS';
  } else if (placeCheck.reviews < 10 && placeCheck.photos < 5 && docScore < 3) {
    novelty = 'KNOWN_LOW_DOC';
  } else {
    novelty = 'KNOWN';
  }
  
  return {
    candidateId: cand.id,
    novelty,
    documentation,
    documentationScore: Math.min(docScore, 10),
  };
}

async function checkPlaceProvider(cand: any): Promise<{ present: boolean; reviews: number; photos: number }> {
  if (!cand.centroid) {
    return { present: false, reviews: 0, photos: 0 };
  }
  
  try {
    // Extract centroid coordinates
    const coords = parseCentroid(cand.centroid);
    if (!coords) return { present: false, reviews: 0, photos: 0 };
    
    const { searchPlacesNearby } = await import('@/lib/places/geoapify');
    const results = await searchPlacesNearby(coords.lat, coords.lon, 500);

    if (results.length > 0) {
      for (const result of results) {
        const nameMatch = checkNameMatch(cand.nameVariants, result.name);
        if (nameMatch > 0.7) {
          return {
            present: true,
            reviews: result.user_ratings_total || 0,
            photos: result.photos?.length || 0,
          };
        }
      }
    }
    
    return { present: false, reviews: 0, photos: 0 };
  } catch {
    return { present: false, reviews: 0, photos: 0 };
  }
}

function checkNameMatch(candidateVariants: any[], placeName: string): number {
  const placeLower = placeName.toLowerCase();
  let maxScore = 0;
  
  for (const variant of candidateVariants) {
    const score = stringSimilarity(variant.text.toLowerCase(), placeLower);
    maxScore = Math.max(maxScore, score);
  }
  
  return maxScore;
}

async function checkOSM(cand: any): Promise<boolean> {
  if (!cand.centroid) return false;
  
  try {
    const coords = parseCentroid(cand.centroid);
    if (!coords) return false;
    
    // Query Overpass for nearby features
    const query = `
      [out:json][timeout:10];
      (
        node["name"~"${escapeRegExp(cand.nameVariants?.[0]?.text || '')}",i](around:200,${coords.lat},${coords.lon});
        way["name"~"${escapeRegExp(cand.nameVariants?.[0]?.text || '')}",i](around:200,${coords.lat},${coords.lon});
      );
      out count;
    `;
    
    const response = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      body: query,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    });
    
    const data = await response.json();
    return data.elements && data.elements.length > 0;
  } catch {
    return false;
  }
}

async function checkWikidata(cand: any): Promise<boolean> {
  if (!cand.centroid) return false;
  
  try {
    const coords = parseCentroid(cand.centroid);
    if (!coords) return false;
    
    // Search Wikidata for nearby entities
    const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(cand.nameVariants?.[0]?.text || '')}&language=en&format=json&limit=5`;
    const response = await fetch(url);
    const data = await response.json();
    
    if (data.search && data.search.length > 0) {
      // Check if any has coordinates near our candidate
      for (const entity of data.search) {
        if (entity.coordinates) {
          const entityLat = parseFloat(entity.coordinates.lat);
          const entityLon = parseFloat(entity.coordinates.lon);
          const distance = haversineDistance(coords.lat, coords.lon, entityLat, entityLon);
          if (distance < 5) return true; // Within 5km
        }
      }
    }
    
    return false;
  } catch {
    return false;
  }
}

async function checkWikipedia(cand: any): Promise<boolean> {
  // Similar to Wikidata but for Wikipedia
  try {
    const searchTerm = cand.nameVariants?.[0]?.text || '';
    if (!searchTerm) return false;
    
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${cand.centroid?.lat || 0}|${cand.centroid?.lon || 0}&gsradius=2000&gslimit=5&format=json`;
    const response = await fetch(url);
    const data = await response.json();
    
    return data.query?.geosearch?.length > 0;
  } catch {
    return false;
  }
}

async function checkInternalCorpus(cand: any): Promise<{ present: boolean; articles: number }> {
  // Check against existing published places
  try {
    if (!cand.centroid) return { present: false, articles: 0 };
    
    const coords = parseCentroid(cand.centroid);
    if (!coords) return { present: false, articles: 0 };
    
    const nearby = await db
      .select({ id: place.id, nameEn: place.nameEn })
      .from(place)
      .where(sql`
        ST_DWithin(
          ${place.accessPoint},
          ST_SetSRID(ST_MakePoint(${coords.lon}, ${coords.lat}), 4326)::geography,
          2000
        )
      `)
      .limit(10);
    
    let articles = 0;
    for (const p of nearby) {
      if (checkNameMatch(cand.nameVariants, p.nameEn) > 0.7) {
        articles++;
      }
    }
    
    return { present: articles > 0, articles };
  } catch {
    return { present: false, articles: 0 };
  }
}

function parseCentroid(centroid: any): { lat: number; lon: number } | null {
  if (!centroid) return null;
  if (typeof centroid === 'string') {
    const match = centroid.match(/POINT\s*\(\s*([\d.-]+)\s+([\d.-]+)\s*\)/);
    if (match) {
      return { lon: parseFloat(match[1]), lat: parseFloat(match[2]) };
    }
    try {
      const parsed = JSON.parse(centroid);
      if (parsed.type === 'Point' && Array.isArray(parsed.coordinates)) {
        return { lon: parsed.coordinates[0], lat: parsed.coordinates[1] };
      }
    } catch {}
  }
  return null;
}

function haversineDistance(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

function toRad(deg: number): number {
  return deg * Math.PI / 180;
}

function stringSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  
  const len1 = a.length;
  const len2 = b.length;
  const matchDistance = Math.floor(Math.max(len1, len2) / 2) - 1;
  
  const aMatches = new Array(len1).fill(false);
  const bMatches = new Array(len2).fill(false);
  
  let matches = 0;
  let transpositions = 0;
  
  for (let i = 0; i < len1; i++) {
    const start = Math.max(0, i - matchDistance);
    const end = Math.min(i + matchDistance + 1, len2);
    
    for (let j = start; j < end; j++) {
      if (!bMatches[j] && a[i] === b[j]) {
        aMatches[i] = true;
        bMatches[j] = true;
        matches++;
        break;
      }
    }
  }
  
  if (matches === 0) return 0;
  
  let k = 0;
  for (let i = 0; i < len1; i++) {
    if (aMatches[i]) {
      while (!bMatches[k]) k++;
      if (a[i] !== b[k]) transpositions++;
      k++;
    }
  }
  
  const jaro = (matches / len1 + matches / len2 + (matches - transpositions / 2) / matches) / 3;
  
  let prefix = 0;
  for (let i = 0; i < Math.min(len1, len2, 4); i++) {
    if (a[i] === b[i]) prefix++;
    else break;
  }
  
  return jaro + 0.1 * prefix * (1 - jaro);
}

function escapeRegExp(string: string): string {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
