/**
 * @deprecated Google Places has been replaced by Geoapify.
 *
 * This module only re-exports the old function names so third-party or
 * not-yet-migrated call sites keep compiling. New code should import from
 * `@/lib/places/geoapify`.
 */

export {
  crawlTourismRadius as crawlGoogleTourismRadius,
  geocodePlaceWithGeoapify as geocodePlaceWithGoogleFirst,
  getPhotoUrl,
  getPlaceDetails,
  getPlacePhotoUrls,
  getTrendingPlacesInRegion,
  hasPlacesProvider,
  mapPlaceTypesToFacets as mapGoogleTypesToFacets,
  placeToCard as googlePlaceToPlaceCard,
  searchPlacesByText,
  searchPlacesNearby,
  toNearbyPlaceCard,
} from './geoapify';

export type {
  PlacePhotoOptions,
  PlaceRecord as GooglePlace,
} from './geoapify';
