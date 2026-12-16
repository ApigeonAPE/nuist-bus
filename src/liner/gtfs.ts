import type { GtfsStaticFiles, TransitNetwork } from "./types.ts";

function csvEscape(val: string | number): string {
  const s = String(val);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replaceAll('"', '""')}"`;
  }
  return s;
}

function toCsv(headers: string[], rows: (string | number)[][]): string {
  const lines = [headers.join(",")];
  for (const r of rows) {
    lines.push(r.map(csvEscape).join(","));
  }
  return lines.join("\n") + "\n";
}

/**
 * 导出标准 GTFS Static 文本文件集合（WGS-84，支持多条线路共用物理站点）。
 * 严格遵守 GTFS 规范：每条真实线路独立记录，绝不伪造“1号线/2号线”假 route_id。
 */
export function buildGtfsStatic(network: TransitNetwork): GtfsStaticFiles {
  const agency = toCsv(
    ["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_lang"],
    [[network.agencyId, network.agencyName, network.agencyUrl, network.timezone, "zh"]],
  );

  const routes = toCsv(
    ["route_id", "agency_id", "route_short_name", "route_long_name", "route_type"],
    network.routes.map((r) => [
      r.id,
      network.agencyId,
      r.shortName,
      r.longName,
      3, // 3 = Bus
    ]),
  );

  const stops = toCsv(
    ["stop_id", "stop_name", "stop_lat", "stop_lon"],
    network.stops.map((s) => [s.id, s.name, s.wgs84.lat, s.wgs84.lng]),
  );

  const shapeRows: (string | number)[][] = [];
  for (const r of network.routes) {
    const shapeId = `${r.id}-shape`;
    for (let idx = 0; idx < r.shape.length; idx++) {
      const pt = r.shape[idx];
      shapeRows.push([
        shapeId,
        pt.lat,
        pt.lng,
        idx + 1,
        Math.round(r.cumDistMeters[idx] * 10) / 10,
      ]);
    }
  }

  const shapes = toCsv(
    ["shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence", "shape_dist_traveled"],
    shapeRows,
  );

  return {
    "agency.txt": agency,
    "routes.txt": routes,
    "stops.txt": stops,
    "shapes.txt": shapes,
  };
}
