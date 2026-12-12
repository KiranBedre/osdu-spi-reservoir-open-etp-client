import { Energistics, EtpUri } from "../client/ResqmlClient";

import type { OSDUContext } from "./OsduContext";

import {
  AccessControlList,
  AbstractSpatialLocation,
  Data,
  GeoJSONPointType,
  LegalMetaData,
  ParentList,
  StickyType,
  Wgs84CoordinatesType,
  WorkProduct
} from "./Generated/work-product/WorkProduct.1.0.0";

type SpatialAggregation = "Polygon" | "Point";
type CoordinatePosition = [number, number, number?];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const getAllWgs84Coordinates = (
  spatialLocation: AbstractSpatialLocation
): CoordinatePosition[] => {
  const wgs84Coordinates = spatialLocation.Wgs84Coordinates;
  if (!wgs84Coordinates) return [];

  const positions: CoordinatePosition[] = [];
  const visit = (item: unknown): void => {
    if (Array.isArray(item)) {
      if (
        item.length >= 2 &&
        typeof item[0] === "number" &&
        Number.isFinite(item[0]) &&
        typeof item[1] === "number" &&
        Number.isFinite(item[1])
      ) {
        positions.push([
          item[0],
          item[1],
          typeof item[2] === "number" && Number.isFinite(item[2])
            ? item[2]
            : undefined
        ]);
      } else {
        item.forEach(visit);
      }
      return;
    }

    if (!isRecord(item)) return;
    for (const key of ["coordinates", "features", "geometry", "geometries"]) {
      if (key in item) visit(item[key]);
    }
  };

  visit(wgs84Coordinates);
  return positions;
};

const getBounds = (
  positions: readonly CoordinatePosition[]
): { minX: number; minY: number; maxX: number; maxY: number } =>
  positions.reduce(
    (bounds, [x, y]) => ({
      minX: Math.min(bounds.minX, x),
      minY: Math.min(bounds.minY, y),
      maxX: Math.max(bounds.maxX, x),
      maxY: Math.max(bounds.maxY, y)
    }),
    {
      minX: Number.POSITIVE_INFINITY,
      minY: Number.POSITIVE_INFINITY,
      maxX: Number.NEGATIVE_INFINITY,
      maxY: Number.NEGATIVE_INFINITY
    }
  );

const safeAverage = (values: readonly number[]): number => {
  const n = values.length;
  if (n === 0) return NaN;

  return values.reduce((sum, value) => sum + value / n, 0);
};

const getBarycenter = (positions: readonly CoordinatePosition[]): number[] => {
  const count = positions.length;
  const result = [
    safeAverage(positions.map(position => position[0])),
    safeAverage(positions.map(position => position[1]))
  ];
  const verticalCoordinates = positions
    .map(position => position[2])
    .filter((coordinate): coordinate is number => coordinate !== undefined);
  if (verticalCoordinates.length === count) {
    result.push(safeAverage(verticalCoordinates));
  }
  return result;
};

const aggregateSpatialPositions = (
  positions: readonly CoordinatePosition[],
  aggregation: SpatialAggregation
): AbstractSpatialLocation | undefined => {
  if (positions.length === 0) return undefined;

  const result: AbstractSpatialLocation = {};

  if (aggregation === "Point") {
    result.Wgs84Coordinates = {
      type: Wgs84CoordinatesType.FeatureCollection,
      features: [
        {
          type: StickyType.Feature,
          properties: {},
          geometry: {
            type: GeoJSONPointType.Point,
            coordinates: getBarycenter(positions)
          }
        }
      ]
    };
  } else {
    const { minX, minY, maxX, maxY } = getBounds(positions);
    const ring = [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
      [minX, minY]
    ];
    result.Wgs84Coordinates = {
      type: Wgs84CoordinatesType.FeatureCollection,
      bbox: [minX, minY, maxX, maxY],
      features: [
        {
          type: StickyType.Feature,
          properties: {},
          geometry: { type: GeoJSONPointType.Polygon, coordinates: [ring] }
        }
      ]
    };
  }
  return result;
};

export const createSpatialLocationAggregator = (
  aggregation: SpatialAggregation
): {
  add: (location: AbstractSpatialLocation) => void;
  result: () => AbstractSpatialLocation | undefined;
} => {
  const positions: CoordinatePosition[] = [];
  return {
    add: location => {
      positions.push(...getAllWgs84Coordinates(location));
    },
    result: () => aggregateSpatialPositions(positions, aggregation)
  };
};

class WorkProductOSDU implements WorkProduct {
  public acl: AccessControlList = { owners: [], viewers: [] };
  public kind = "osdu:wks:work-product--WorkProduct:1.0.0";
  public legal: LegalMetaData = {
    legaltags: [],
    otherRelevantDataCountries: []
  };
  public ancestry?: ParentList;
  public createTime: Date;
  public id: string;
  public modifyTime: Date;
  public version: number;
  public tags?: { [key: string]: string };
  public meta?: undefined; //FrameOfReferenceMetaDataItem[];
  public data: Data;

  constructor(
    dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace,
    context: OSDUContext
  ) {
    this.ancestry = undefined;
    this.createTime = new Date(Number(dataspace.storeCreated / BigInt(1000)));
    this.modifyTime = dataspace.storeLastWrite
      ? new Date(Number(dataspace.storeLastWrite / BigInt(1000)))
      : this.createTime;
    const etpUri = new EtpUri(dataspace.uri);
    this.id = `${
      context.partition
    }:work-product--WorkProduct:${context.datasetId(etpUri)}`;
    this.version = 1;

    this.data = {
      ExistenceKind: context.addReferenceData("ExistenceKind", "Prototype"),
      ResourceCurationStatus: undefined,
      ResourceHomeRegionID: undefined,
      ResourceHostRegionIDs: undefined,
      ResourceLifecycleStatus: undefined,
      ResourceSecurityClassification: undefined,
      Source: undefined,
      TechnicalAssuranceID: undefined,
      Annotations: undefined,
      AuthorIDs: undefined,
      BusinessActivities: undefined,
      Components: [],
      CreationDateTime: this.createTime,
      Description: "Build from Reservoir DMS",
      IsDiscoverable: true,
      IsExtendedLoad: false,
      LineageAssertions: undefined,
      Name: dataspace.path,
      SpatialArea: undefined,
      SpatialPoint: undefined,
      SubmitterName: context.submitter,
      Tags: undefined,
      ExtensionProperties: {
        ETPDataspace: dataspace.uri
      }
    };

    this.tags = context.tags;

    const dataspaceLegalACL = context.dataspaceACLs.get(dataspace.uri);
    if (dataspaceLegalACL !== undefined) {
      this.acl = dataspaceLegalACL.acl;
      this.legal = dataspaceLegalACL.legal;
    }
  }
}

export const WorkProductManifest = (
  dataspace: Energistics.Etp.v12.Datatypes.Object.Dataspace,
  context: OSDUContext
): WorkProduct => new WorkProductOSDU(dataspace, context);
