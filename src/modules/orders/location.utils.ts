export type LocationSource = "text_only" | "pin_manual" | "maps_link" | "whatsapp_location";

export interface Coordinates {
  lat: number;
  lng: number;
}

export function buildGoogleMapsUrl(lat: number, lng: number): string {
  return `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;
}

function isValidCoords(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Extrae coordenadas lat/lng de los formatos comunes de URLs de Google Maps.
 */
export function extractCoordsFromMapsUrl(rawUrl: string): Coordinates | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  const patterns: RegExp[] = [
    // @19.4326077,-99.133208,17z
    /@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/,
    // !3d19.4326077!4d-99.133208
    /!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/,
    // ?q=19.4326,-99.1332 o &query=19.4326,-99.1332 o ll=19.4326,-99.1332
    /[?&](?:q|query|ll)=(-?\d+(?:\.\d+)?)(?:,|%2C)\s*(-?\d+(?:\.\d+)?)/i,
    // /maps/search/19.4326,-99.1332
    /\/maps\/search\/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/i,
  ];

  for (const regex of patterns) {
    const match = trimmed.match(regex);
    if (match?.[1] && match[2]) {
      const lat = Number(match[1]);
      const lng = Number(match[2]);
      if (isValidCoords(lat, lng)) {
        return { lat, lng };
      }
    }
  }

  return null;
}

const ALLOWED_REDIRECT_HOSTS = new Set([
  "maps.app.goo.gl",
  "goo.gl",
  "g.co",
  "maps.google.com",
  "www.google.com",
  "google.com",
]);

/**
 * Intenta extraer lat/lng de un enlace de Google Maps (incluyendo links acortados
 * como maps.app.goo.gl siguiendo el redirect). Nunca lanza excepción para no bloquear pedidos.
 */
export async function resolveMapsUrlCoords(mapsUrl: string): Promise<Coordinates | null> {
  const direct = extractCoordsFromMapsUrl(mapsUrl);
  if (direct) return direct;

  let parsed: URL;
  try {
    parsed = new URL(mapsUrl.trim());
  } catch {
    return null;
  }

  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    !ALLOWED_REDIRECT_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    return null;
  }

  try {
    const res = await fetch(parsed.toString(), {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(4000),
    });
    if (res.url) {
      return extractCoordsFromMapsUrl(res.url);
    }
  } catch {
    // Silencioso: no bloquear creación/edición del pedido si falla la red
  }

  return null;
}

export async function normalizeOrderLocation(input: {
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  mapsUrl?: string | null | undefined;
  locationSource?: LocationSource | undefined;
}): Promise<{
  lat: number | null;
  lng: number | null;
  mapsUrl: string | null;
  locationSource: LocationSource;
}> {
  let lat = input.lat ?? null;
  let lng = input.lng ?? null;
  let mapsUrl = input.mapsUrl?.trim() ? input.mapsUrl.trim() : null;
  const hadExplicitMapsUrl = Boolean(mapsUrl);

  if (mapsUrl && (lat === null || lng === null)) {
    const resolved = await resolveMapsUrlCoords(mapsUrl);
    if (resolved) {
      lat = resolved.lat;
      lng = resolved.lng;
    }
  } else if (lat !== null && lng !== null && !mapsUrl) {
    mapsUrl = buildGoogleMapsUrl(lat, lng);
  }

  const locationSource: LocationSource =
    input.locationSource ??
    (hadExplicitMapsUrl
      ? "maps_link"
      : lat !== null && lng !== null
        ? "pin_manual"
        : "text_only");

  return { lat, lng, mapsUrl, locationSource };
}
