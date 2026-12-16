import type {
  GeoJsonFeatureCollection,
  GeoJsonPointFeature,
  NormalizedBus,
} from "./types.ts";

export interface BusGeoJsonProperties {
  id: string;
  label: string;
  speedKmh: number;
  speedMs: number;
  headingDeg: number | null;
  motionStatus: NormalizedBus["motionStatus"];
  affineRegion: string | null;
  crs: NormalizedBus["crs"];
  observedAt: string;
}

/**
 * 将第一层清洗后的标准定位数据导出为标准 GeoJSON FeatureCollection
 */
export function busesToGeoJson(
  buses: readonly NormalizedBus[],
): GeoJsonFeatureCollection<BusGeoJsonProperties> {
  const features: GeoJsonPointFeature<BusGeoJsonProperties>[] = buses.map(
    (b) => ({
      type: "Feature",
      id: b.id,
      geometry: {
        type: "Point",
        coordinates: [b.position.lng, b.position.lat],
      },
      properties: {
        id: b.id,
        label: b.label,
        speedKmh: b.speedKmh,
        speedMs: b.speedMs,
        headingDeg: b.headingDeg,
        motionStatus: b.motionStatus,
        affineRegion: b.affineRegion,
        crs: b.crs,
        observedAt: b.observedAt,
      },
    }),
  );

  return {
    type: "FeatureCollection",
    features,
  };
}
