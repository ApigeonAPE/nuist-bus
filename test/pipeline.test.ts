import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import mapConfigJson from "../config/map.json" with { type: "json" };
import {
  busesToGeoJson,
  convertPositions,
  pixelToWgs84,
  wgs84ToPixel,
} from "../src/converter/index.ts";
import type {
  NormalizedBus,
  RawBusPosition,
  XbMapConfig,
} from "../src/converter/index.ts";
import {
  buildGtfsRtVehiclePositions,
  buildGtfsStatic,
  createTransitNetwork,
  matchBusesToNetwork,
} from "../src/liner/index.ts";
import type { NetworkInput, TransitNetwork, VehicleTrackState } from "../src/liner/index.ts";
import { createWorkerHandler, handleRequest } from "../worker/index.ts";

const mapConfig = mapConfigJson as XbMapConfig;
const sampleNetworkJson = JSON.parse(
  fs.readFileSync(
    path.resolve(import.meta.dirname, "..", "config", "network.json.sample"),
    "utf-8",
  ),
) as NetworkInput;

// 加载真实采集的两帧南信大校车数据
const studyDir = path.resolve(import.meta.dirname, "..", "..");
const frame1Raw: RawBusPosition[] = JSON.parse(
  fs.readFileSync(path.join(studyDir, "schoolbus.json"), "utf-8"),
);
const frame2Txt = fs.readFileSync(
  path.join(studyDir, "schoolbus_sample2.txt"),
  "utf-8",
);
const frame2Raw: RawBusPosition[] = JSON.parse(
  frame2Txt.split(/\r?\n\r?\n/, 2)[1],
);

function buildSampleMultiRouteNetwork(): TransitNetwork {
  return createTransitNetwork({
    stops: [
      { id: "stop-a", name: "共用起点A", wgs84: { lng: 118.700, lat: 32.200 } },
      { id: "stop-b", name: "共用中转B", wgs84: { lng: 118.705, lat: 32.200 } },
      { id: "stop-c1", name: "北支线C1", wgs84: { lng: 118.708, lat: 32.204 } },
      { id: "stop-c2", name: "南支线C2", wgs84: { lng: 118.708, lat: 32.196 } },
    ],
    routes: [
      {
        id: "line-1",
        shortName: "1号线",
        longName: "校园1号线（北支线）",
        stopIds: ["stop-a", "stop-b", "stop-c1"],
        shape: [
          { lng: 118.700, lat: 32.200 },
          { lng: 118.705, lat: 32.200 },
          { lng: 118.708, lat: 32.204 },
        ],
      },
      {
        id: "line-2",
        shortName: "2号线",
        longName: "校园2号线（南支线）",
        stopIds: ["stop-a", "stop-b", "stop-c2"],
        shape: [
          { lng: 118.700, lat: 32.200 },
          { lng: 118.705, lat: 32.200 },
          { lng: 118.708, lat: 32.196 },
        ],
      },
    ],
    campusRegions: mapConfig.geo,
    depots: [{ name: "测试车场", lng: 118.698, lat: 32.200, radiusMeters: 60 }],
  });
}

test("Config files: config/map.json and config/network.json.sample load cleanly", () => {
  const { wgs84, affineRegion } = pixelToWgs84(21144, 13657, {
    config: mapConfig,
    flipY: true,
  });
  assert.equal(affineRegion, "校本部");
  const back = wgs84ToPixel(wgs84.lng, wgs84.lat, {
    config: mapConfig,
    flipY: true,
  });
  assert.ok(back);
  assert.ok(Math.abs(back.x - 21144) < 0.01);
  assert.ok(Math.abs(back.y - 13657) < 0.01);

  const exampleNet = createTransitNetwork(sampleNetworkJson, { mapConfig });
  assert.equal(exampleNet.stops.length, 12);
  assert.equal(exampleNet.routes.length, 2);
  assert.equal(exampleNet.campusRegions.length, 2);
});

test("Layer 1: converter keeps all vehicles lossless and computes pure motion status", () => {
  const f1 = convertPositions(frame1Raw, {
    config: mapConfig,
    crs: "wgs84",
    observedAt: "2026-12-16T08:58:00.000Z",
  });
  assert.equal(f1.length, 12);
  const nxd12 = f1.find((b) => b.label === "NXD12");
  assert.ok(nxd12);
  assert.equal(nxd12.affineRegion, null);
  assert.ok(nxd12.wgs84.lng > 120.2 && nxd12.wgs84.lat < 31.5);

  const f2 = convertPositions(frame2Raw, {
    config: mapConfig,
    previous: f1,
    observedAt: "2026-12-16T09:05:00.000Z",
  });

  const nxd5 = f2.find((b) => b.label === "NXD5")!;
  assert.equal(nxd5.motionStatus, "stale_suspected");

  const nxd2 = f2.find((b) => b.label === "NXD2")!;
  assert.equal(nxd2.motionStatus, "stopped");

  const nxd10 = f2.find((b) => b.label === "NXD10")!;
  assert.ok(nxd10.headingDeg !== null);

  const f2Gcj = convertPositions(frame2Raw, { config: mapConfig, crs: "gcj02" });
  const nxd10Gcj = f2Gcj.find((b) => b.label === "NXD10")!;
  assert.ok(nxd10Gcj.position.lng > nxd10Gcj.wgs84.lng);
  assert.ok(nxd10Gcj.position.lat < nxd10Gcj.wgs84.lat);

  const fc = busesToGeoJson(f2);
  assert.equal(fc.type, "FeatureCollection");
  assert.equal(fc.features.length, 12);
  assert.equal(fc.features[0].geometry.type, "Point");
});

test("Layer 2 (Multi-route): shared segment displays '1号线/2号线' without breaking GTFS/GTFS-RT, then resolves & unlocks on redispatch", () => {
  const network = buildSampleMultiRouteNetwork();

  const gtfsStatic = buildGtfsStatic(network);
  assert.equal(gtfsStatic["routes.txt"].trim().split("\n").length, 3);
  assert.equal(gtfsStatic["stops.txt"].trim().split("\n").length, 5);
  assert.equal(gtfsStatic["routes.txt"].includes("1号线/2号线"), false);

  const makeBus = (lng: number, lat: number, speedKmh: number, ts: string): NormalizedBus => ({
    id: "bus-1",
    label: "BUS1",
    wgs84: { lng, lat },
    position: { lng, lat },
    crs: "wgs84",
    speedKmh,
    speedMs: Math.round((speedKmh / 3.6) * 100) / 100,
    headingDeg: 90,
    affineRegion: "校本部",
    motionStatus: speedKmh > 0 ? "moving" : "stopped",
    observedAt: ts,
    rawPixel: { x: 0, y: 0 },
  });

  const tracks = new Map<string, VehicleTrackState>();

  matchBusesToNetwork([makeBus(118.701, 32.200, 18, "2026-12-16T09:00:00Z")], { network, tracks });
  const [ambiguous] = matchBusesToNetwork(
    [makeBus(118.7025, 32.200, 18, "2026-12-16T09:00:15Z")],
    { network, tracks },
  );
  assert.equal(ambiguous.isAmbiguous, true);
  assert.equal(ambiguous.routeId, null);
  assert.equal(ambiguous.displayRouteName, "1号线/2号线");
  assert.equal(ambiguous.nextStop?.id, "stop-b");

  const rtAmbig = buildGtfsRtVehiclePositions([ambiguous]);
  assert.equal(rtAmbig.entity[0].vehicle.trip, undefined);
  assert.equal(rtAmbig.entity[0].vehicle.stop_id, "stop-b");
  assert.equal(rtAmbig.entity[0].vehicle.vehicle.label, "BUS1 (1号线/2号线)");

  const [lockedLine2] = matchBusesToNetwork(
    [makeBus(118.7065, 32.198, 18, "2026-12-16T09:01:00Z")],
    { network, tracks },
  );
  assert.equal(lockedLine2.isAmbiguous, false);
  assert.equal(lockedLine2.routeId, "line-2");
  assert.equal(lockedLine2.displayRouteName, "2号线");
  assert.equal(lockedLine2.nextStop?.id, "stop-c2");

  const rtLocked = buildGtfsRtVehiclePositions([lockedLine2]);
  assert.equal(rtLocked.entity[0].vehicle.trip?.route_id, "line-2");
  assert.equal(rtLocked.entity[0].vehicle.vehicle.label, "BUS1");

  const [parked] = matchBusesToNetwork(
    [makeBus(118.698, 32.200, 0, "2026-12-16T09:10:00Z")],
    { network, tracks },
  );
  assert.equal(parked.inDepot, true);
  assert.equal(tracks.get("bus-1")?.lockedRouteId, null);

  matchBusesToNetwork([makeBus(118.705, 32.200, 18, "2026-12-16T09:15:00Z")], { network, tracks });
  const [redispatchedLine1] = matchBusesToNetwork(
    [makeBus(118.7065, 32.202, 18, "2026-12-16T09:15:30Z")],
    { network, tracks },
  );
  assert.equal(redispatchedLine1.isAmbiguous, false);
  assert.equal(redispatchedLine1.routeId, "line-1");
  assert.equal(redispatchedLine1.displayRouteName, "1号线");
});

test("Worker: serves converter endpoints out-of-the-box and liner/GTFS endpoints when network is configured", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(frame2Raw), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

  try {
    const resBuses = await handleRequest(new Request("https://example.workers.dev/api/buses?crs=gcj02"));
    assert.equal(resBuses.status, 200);
    assert.equal(resBuses.headers.get("Access-Control-Allow-Origin"), "*");
    const busesData = (await resBuses.json()) as { crs: string; count: number };
    assert.equal(busesData.crs, "gcj02");
    assert.equal(busesData.count, 12);

    const resUnconfigured = await handleRequest(new Request("https://example.workers.dev/api/matched"));
    assert.equal(resUnconfigured.status, 501);

    const network = buildSampleMultiRouteNetwork();
    const handlerWithNet = createWorkerHandler({ mapConfig, network });

    const resMatched = await handlerWithNet(new Request("https://example.workers.dev/api/matched"));
    assert.equal(resMatched.status, 200);
    const matchedData = (await resMatched.json()) as { count: number };
    assert.equal(matchedData.count, 11);

    const resGeo = await handlerWithNet(
      new Request("https://example.workers.dev/api/buses.geojson?includeNetwork=true"),
    );
    assert.equal(resGeo.status, 200);
    const geo = (await resGeo.json()) as { features: unknown[] };
    assert.equal(geo.features.length, 18);

    const resStops = await handlerWithNet(new Request("https://example.workers.dev/api/gtfs/stops.txt"));
    assert.equal(resStops.status, 200);
    assert.ok((await resStops.text()).includes("共用起点A"));
  } finally {
    globalThis.fetch = origFetch;
  }
});
