// ============================================================================
// Copyright 2019-2023 Emerson Paradigm Holding LLC. All rights reserved.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ============================================================================

import "jest";

import { ResqmlClient, SimpleJson } from "../index";
import { EtpUri, IResqmlDataObject } from "../lib/client/ResqmlClient";
import {
  obj_FaultInterpretation,
  obj_GenericFeatureInterpretation,
  obj_Grid2dRepresentation,
  obj_LocalTime3dCrs,
  obj_PolylineSetRepresentation,
  obj_SeismicLatticeFeature
} from "../lib/mlTypes/xmlns/www.energistics.org/energyml/resqmlv201/resqmlv2";
import * as eml23 from "../lib/mlTypes/xmlns/www.energistics.org/energyml/resqmlv22/commonv2";
import * as resqml22 from "../lib/mlTypes/xmlns/www.energistics.org/energyml/resqmlv22/resqmlv2";
import "../lib/jsonTypes/ResqmlOsdu";
import { SeismicFaultOSDU } from "../lib/jsonTypes/SeismicFault";
import { SeismicFault22OSDU } from "../lib/jsonTypes/SeismicFault22";
import { ResqmlWorkProductComponent } from "../lib/jsonTypes/WorkProductComponent";
import { OSDUContext } from "../lib/jsonTypes/OsduContext";

const createPolylineSetTestEnvironment = () => {
  const context = new OSDUContext("test", "test");
  const client = Object.create(ResqmlClient.prototype) as ResqmlClient;
  jest.spyOn(client, "getObjects").mockResolvedValue([]);
  jest.spyOn(client, "getSources").mockResolvedValue([]);
  jest
    .spyOn(ResqmlWorkProductComponent, "createSpatialInfo")
    .mockResolvedValue({
      SpatialPoint: undefined,
      SpatialArea: undefined,
      FrameOfReferenceCRS: {
        kind: "CRS",
        persistableReference: ""
      },
      NodeCount: undefined,
      Domain: "Time"
    });

  return { context, client };
};

const generalExpectations = (fault: {
  kind: string;
  meta?: { kind: string; persistableReference: string }[];
  data: {
    RepresentationType?: string;
    InterpretationID?: string;
    InterpretationName?: string;
    DomainTypeID?: string;
    LocalModelCompoundCrsID?: string;
    RepresentationRole?: string;
    Interpreter?: string;
  };
}) => {
  expect(fault.kind).toBe(
    "osdu:wks:work-product-component--SeismicFault:2.0.0"
  );
  expect(fault.data.InterpretationID).toBe(
    `test:work-product-component--FaultInterpretation:${fixtureUuids.faultInterpretation}:`
  );
  expect(fault.data.InterpretationName).toBe(fixtureTitles.faultInterpretation);
  expect(fault.data.DomainTypeID).toBe(
    "test:reference-data--DomainType:Time:"
  );
  expect(fault.data.LocalModelCompoundCrsID).toBe(
    `test:work-product-component--LocalModelCompoundCrs:${fixtureUuids.localCrs}:`
  );
  expect(fault.data.RepresentationRole).toBe(
    "test:reference-data--RepresentationRole:FaultSticks:"
  );
  expect(fault.data.Interpreter).toBe("Unit test");
  expect(fault.data.RepresentationType).toBe(
    "test:reference-data--RepresentationType:PolylineSet:"
  );
  // This property "type" was present SeismicFault 1.3.0 only and no more from 2.0.0
  expect(fault.data).not.toHaveProperty("Type");
};

const dataspace = "test/polylineSetRepresentation";
const fixtureUuids = {
  nonSeismicRepresentation: "8b685dc8-d118-4a74-8823-d9cfd4ab0bbf",
  seismic3dRepresentation: "1580ddfe-d740-4f5b-bf9c-7fbb9d191daa",
  seismic2dRepresentation: "79be4a45-5b94-434a-b607-b616cf2144b3",
  faultInterpretation: "3580ddfe-d740-4f5b-bf9c-7fbb9d191d1a",
  seismicSurveyFeature: "4580ddfe-d740-4f5b-bf9c-7fbb9d191d1a",
  seismicSurveyInterpretation: "5580ddfe-d740-4f5b-bf9c-7fbb9d191d1a",
  binGrid: "2580ddfe-d740-4f5b-bf9c-7fbb9d191d1a",
  localCrs: "6580ddfe-d740-4f5b-bf9c-7fbb9d191d1a",
  seismicLine: "9580ddfe-d740-4f5b-bf9c-7fbb9d191d1a"
};
const fixtureTitles = {
  nonSeismicRepresentation: "Fault sticks on XYZ only",
  seismic3dRepresentation: "Fault sticks on 3d seismic",
  seismic2dRepresentation: "Fault sticks on 2d seismic",
  faultInterpretation: "Fault interpretation",
  seismicSurveyFeature: "Seismic survey",
  seismicSurveyInterpretation: "Seismic survey interpretation",
  binGrid: "Bin Grid",
  localCrs: "Local time CRS",
  seismicLine: "Seismic Line"
};

describe("RESQML 2.0.1 PolylineSetRepresentation conversion", () => {
  let context: OSDUContext;
  let client: ResqmlClient;
  let faultInterpretation: SimpleJson<obj_FaultInterpretation>;
  let localCrs: SimpleJson<obj_LocalTime3dCrs>;

  const createPolylineSetRepresentationUri = (uuid: string) =>
    EtpUri.createObjectUri(
      dataspace,
      "resqml",
      "20",
      "obj_PolylineSetRepresentation",
      uuid
    ).uri;

  const createRepresentation = (
    uuid: string,
    title: string,
    seismicCoordinates?: SimpleJson<obj_PolylineSetRepresentation>["LinePatch"][number]["Geometry"][
      "SeismicCoordinates"
    ]
  ): SimpleJson<obj_PolylineSetRepresentation> =>
    ({
      $type: "resqml20.obj_PolylineSetRepresentation",
      SchemaVersion: "2.0",
      Uuid: uuid,
      Citation: {
        Title: title,
        Originator: "Unit test",
        Creation: new Date("2026-01-01T00:00:00Z"),
        Format: "Unit test"
      },
      RepresentedInterpretation: {
        ContentType:
          "application/x-resqml+xml;version=2.0;type=obj_FaultInterpretation",
        Title: fixtureTitles.faultInterpretation,
        UUID: fixtureUuids.faultInterpretation,
        _data: faultInterpretation
      },
      LinePatch: [
        {
          PatchIndex: 0,
          ClosedPolylines: {
            $type: "resqml20.BooleanConstantArray",
            Count: 1,
            Value: false
          },
          NodeCountPerPolyline: {
            $type: "resqml20.IntegerConstantArray",
            Count: 1,
            Value: 2
          },
          Geometry: {
            LocalCrs: {
              ContentType:
                "application/x-resqml+xml;version=2.0;type=obj_LocalTime3dCrs",
              Title: fixtureTitles.localCrs,
              UUID: fixtureUuids.localCrs,
              _data: localCrs
            },
            Points: {
              $type: "resqml20.Point3dLatticeArray",
              Origin: {
                Coordinate1: 0,
                Coordinate2: 0,
                Coordinate3: 0
              },
              Offset: [
                {
                  Offset: {
                    Coordinate1: 1,
                    Coordinate2: 0,
                    Coordinate3: 0
                  },
                  Spacing: {
                    $type: "resqml20.DoubleConstantArray",
                    Count: 1,
                    Value: 1
                  }
                }
              ]
            },
            ...(seismicCoordinates === undefined
              ? {}
              : { SeismicCoordinates: seismicCoordinates })
          }
        }
      ]
    }) as SimpleJson<obj_PolylineSetRepresentation>;

  const initFault = async (
    uuid: string,
    representation: SimpleJson<obj_PolylineSetRepresentation>
  ) =>
    new SeismicFaultOSDU(representation, context).initData(
      createPolylineSetRepresentationUri(uuid),
      representation,
      client
    );

  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    faultInterpretation = {
      $type: "resqml20.obj_FaultInterpretation",
      SchemaVersion: "2.0",
      Uuid: fixtureUuids.faultInterpretation,
      Citation: {
        Title: fixtureTitles.faultInterpretation,
        Originator: "Unit test",
        Creation: new Date("2026-01-01T00:00:00Z"),
        Format: "Unit test"
      }
    } as SimpleJson<obj_FaultInterpretation>;
    localCrs = {
      $type: "resqml20.obj_LocalTime3dCrs",
      SchemaVersion: "2.0",
      Uuid: fixtureUuids.localCrs,
      Citation: {
        Title: fixtureTitles.localCrs,
        Originator: "Unit test",
        Creation: new Date("2026-01-01T00:00:00Z"),
        Format: "Unit test"
      },
      TimeUom: "ms"
    } as SimpleJson<obj_LocalTime3dCrs>;
    const binGridUri = EtpUri.createObjectUri(
      dataspace,
      "resqml",
      "20",
      "obj_Grid2dRepresentation",
      fixtureUuids.binGrid
    ).uri;
    const surveyFeatureUuid = fixtureUuids.seismicSurveyFeature;
    const surveyInterpretationUuid = fixtureUuids.seismicSurveyInterpretation;
    const surveyFeature: SimpleJson<obj_SeismicLatticeFeature> = {
      $type: "resqml20.obj_SeismicLatticeFeature",
      SchemaVersion: "2.0",
      Uuid: surveyFeatureUuid,
      Citation: {
        Title: fixtureTitles.seismicSurveyFeature,
        Originator: "Unit test",
        Creation: new Date("2026-01-01T00:00:00Z"),
        Format: "Unit test"
      },
      CrosslineCount: 2,
      CrosslineIndexIncrement: 1,
      FirstCrosslineIndex: 1,
      FirstInlineIndex: 1,
      InlineCount: 2,
      InlineIndexIncrement: 1
    };
    const surveyInterpretation: SimpleJson<obj_GenericFeatureInterpretation> = {
      $type: "resqml20.obj_GenericFeatureInterpretation",
      SchemaVersion: "2.0",
      Uuid: surveyInterpretationUuid,
      Citation: {
        Title: fixtureTitles.seismicSurveyInterpretation,
        Originator: "Unit test",
        Creation: new Date("2026-01-01T00:00:00Z"),
        Format: "Unit test"
      },
      Domain: "time",
      InterpretedFeature: {
        ContentType:
          "application/x-resqml+xml;version=2.0;type=obj_SeismicLatticeFeature",
        Title: fixtureTitles.seismicSurveyFeature,
        UUID: surveyFeatureUuid,
        _data: surveyFeature
      }
    };
    const binGrid: SimpleJson<obj_Grid2dRepresentation> = {
      $type: "resqml20.obj_Grid2dRepresentation",
      SchemaVersion: "2.0",
      Uuid: fixtureUuids.binGrid,
      Citation: {
        Title: fixtureTitles.binGrid,
        Originator: "Unit test",
        Creation: new Date("2026-01-01T00:00:00Z"),
        Format: "Unit test"
      },
      RepresentedInterpretation: {
        ContentType:
          "application/x-resqml+xml;version=2.0;type=obj_GenericFeatureInterpretation",
        Title: fixtureTitles.seismicSurveyInterpretation,
        UUID: surveyInterpretationUuid,
        _data: surveyInterpretation
      },
      Grid2dPatch: {
        FastestAxisCount: 2,
        SlowestAxisCount: 2,
        PatchIndex: 0,
        Geometry: {
          LocalCrs: {
            ContentType:
              "application/x-resqml+xml;version=2.0;type=obj_LocalTime3dCrs",
            Title: fixtureTitles.localCrs,
            UUID: fixtureUuids.localCrs
          },
          Points: {
            $type: "resqml20.Point3dLatticeArray",
            Origin: {
              Coordinate1: 0,
              Coordinate2: 0,
              Coordinate3: 0
            },
            Offset: [
              {
                Offset: {
                  Coordinate1: 1,
                  Coordinate2: 0,
                  Coordinate3: 0
                },
                Spacing: {
                  $type: "resqml20.DoubleConstantArray",
                  Count: 1,
                  Value: 1
                }
              },
              {
                Offset: {
                  Coordinate1: 0,
                  Coordinate2: 1,
                  Coordinate3: 0
                },
                Spacing: {
                  $type: "resqml20.DoubleConstantArray",
                  Count: 1,
                  Value: 1
                }
              }
            ]
          }
        }
      },
      SurfaceRole: "map"
    };
    ({ context, client } = createPolylineSetTestEnvironment());
    context.uriToObject.set(binGridUri, binGrid);
  });

  it("converts a non-seismic PolylineSet", async () => {
    const uuid = fixtureUuids.nonSeismicRepresentation;
    const representation = createRepresentation(
      uuid,
      fixtureTitles.nonSeismicRepresentation
    );

    const fault = await initFault(uuid, representation);

    expect(fault.data.BinGridID).toBeUndefined();
    generalExpectations(fault);
  });

  it("uses the RESQML LineRole as RepresentationRole when the PolylineSet has one", async () => {
    const uuid = fixtureUuids.nonSeismicRepresentation;
    const representation = {
      ...createRepresentation(uuid, fixtureTitles.nonSeismicRepresentation),
      SurfaceRole: "pick"
    };

    const fault = await initFault(uuid, representation);

    expect(fault.data.RepresentationRole).toBe(
      "test:reference-data--RepresentationRole:Pick:"
    );
  });

  it("converts a 3D seismic PolylineSet and links its seismic bin grid", async () => {
    const uuid = fixtureUuids.seismic3dRepresentation;
    const representation = createRepresentation(
      uuid,
      fixtureTitles.seismic3dRepresentation,
      {
        $type: "resqml20.Seismic3dCoordinates",
        SeismicSupport: {
          ContentType:
            "application/x-resqml+xml;version=2.0;type=obj_Grid2dRepresentation",
          Title: fixtureTitles.binGrid,
          UUID: fixtureUuids.binGrid
        }
      }
    );

    const fault = await initFault(uuid, representation);

    expect(fault.data.BinGridID).toBe(
      `test:work-product-component--SeismicBinGrid:${fixtureUuids.binGrid}:`
    );
    generalExpectations(fault);
  });

  it("converts a 2D seismic PolylineSet and links its seismic line", async () => {
    const uuid = fixtureUuids.seismic2dRepresentation;
    const representation = createRepresentation(
      uuid,
      fixtureTitles.seismic2dRepresentation,
      {
        $type: "resqml20.Seismic2dCoordinates",
        SeismicSupport: {
          ContentType:
            "application/x-resqml+xml;version=2.0;type=obj_PolylineRepresentation",
          Title: fixtureTitles.seismicLine,
          UUID: fixtureUuids.seismicLine
        }
      }
    );

    const fault = await initFault(uuid, representation);

    expect(fault.data.BinGridID).toBeUndefined();
    generalExpectations(fault);
  });
});

describe("RESQML 2.2 PolylineSetRepresentation conversion", () => {
  const faultFeatureUuid = "4680ddfe-d740-4f5b-bf9c-7fbb9d191d1a";
  const faultInterpretationUuid = fixtureUuids.faultInterpretation;
  const binGridFeatureUuid = fixtureUuids.seismicSurveyFeature;
  const binGridInterpretationUuid = fixtureUuids.seismicSurveyInterpretation;
  const seismicLineFeatureUuid = "7580ddfe-d740-4f5b-bf9c-7fbb9d191d1a";
  const seismicLineInterpretationUuid = "8580ddfe-d740-4f5b-bf9c-7fbb9d191d1a";
  const seismicLineUuid = fixtureUuids.seismicLine;

  let context: OSDUContext;
  let client: ResqmlClient;
  let faultInterpretation: SimpleJson<resqml22.FaultInterpretation>;
  let localCrs: SimpleJson<eml23.LocalEngineeringCompoundCrs>;

  const citation = (title: string) => ({
    $type: "eml23.Citation",
    Title: title,
    Originator: "Unit test",
    Creation: new Date("2026-01-01T00:00:00Z"),
    Format: "Unit test"
  });

  const dataObjectReference = <T extends IResqmlDataObject>(
    QualifiedType: string,
    Uuid: string,
    Title: string,
    _data?: T
  ) => ({
    $type: "eml23.DataObjectReference",
    QualifiedType,
    Uuid,
    Title,
    ...(_data === undefined ? {} : { _data })
  });

  const setObject = <T extends IResqmlDataObject>(
    type: string,
    uuid: string,
    xml: T
  ) => {
    const uri = EtpUri.createObjectUri(dataspace, "resqml", "22", type, uuid)
      .uri;
    context.uriToObject.set(uri, xml);
  };

  const createPolylineSetRepresentationUri = (uuid: string) =>
    EtpUri.createObjectUri(
      dataspace,
      "resqml",
      "22",
      "PolylineSetRepresentation",
      uuid
    ).uri;

  const createRepresentation = (
    uuid: string,
    title: string,
    geometry: object
  ): SimpleJson<resqml22.PolylineSetRepresentation> =>
    ({
      $type: "resqml22.PolylineSetRepresentation",
      SchemaVersion: "2.2",
      Uuid: uuid,
      Citation: citation(title),
      RepresentedObject: dataObjectReference(
        "resqml22.FaultInterpretation",
        faultInterpretationUuid,
        fixtureTitles.faultInterpretation,
        faultInterpretation
      ),
      LinePatch: [
        {
          $type: "resqml22.PolylineSetPatch",
          NodeCount: 2,
          IntervalCount: 1,
          ClosedPolylines: {
            $type: "eml23.BooleanConstantArray",
            Value: false,
            Count: 1
          },
          NodeCountPerPolyline: {
            $type: "eml23.IntegerConstantArray",
            Value: 2,
            Count: 1
          },
          Geometry: {
            $type: "resqml22.PointGeometry",
            LocalCrs: dataObjectReference(
              "eml23.LocalEngineeringCompoundCrs",
              fixtureUuids.localCrs,
              fixtureTitles.localCrs,
              localCrs
            ),
            Points: {
              $type: "resqml22.Point3dLatticeArray",
              Origin: {
                $type: "resqml22.Point3d",
                Coordinate1: 0,
                Coordinate2: 0,
                Coordinate3: 0
              },
              Dimension: [
                {
                  $type: "resqml22.Point3dLatticeDimension",
                  Direction: {
                    $type: "resqml22.Point3d",
                    Coordinate1: 1,
                    Coordinate2: 0,
                    Coordinate3: 0
                  },
                  Spacing: {
                    $type: "eml23.FloatingPointConstantArray",
                    Count: 1,
                    Value: 1
                  }
                }
              ]
            },
            ...geometry
          }
        }
      ]
    }) as SimpleJson<resqml22.PolylineSetRepresentation>;

  const initFault = async (
    uuid: string,
    representation: SimpleJson<resqml22.PolylineSetRepresentation>
  ) =>
    new SeismicFault22OSDU(representation, context).initData(
      createPolylineSetRepresentationUri(uuid),
      representation,
      client
    );

  afterEach(() => {
    jest.restoreAllMocks();
  });

  beforeEach(() => {
    ({ context, client } = createPolylineSetTestEnvironment());

    localCrs = {
      $type: "eml23.LocalEngineeringCompoundCrs",
      SchemaVersion: "2.3",
      Uuid: fixtureUuids.localCrs,
      Citation: citation(fixtureTitles.localCrs),
      VerticalCrs: {
        $type: "eml23.DataObjectReference",
        QualifiedType: "eml23.VerticalCrs",
        Title: "Vertical CRS",
        Uuid: "a580ddfe-d740-4f5b-bf9c-7fbb9d191d1a"
      },
      OriginVerticalCoordinate: 0,
      VerticalAxis: {
        $type: "eml23.VerticalAxis",
        Direction: "down",
        Uom: "m",
        IsTime: false
      },
      LocalEngineering2dCrs: {
        $type: "eml23.DataObjectReference",
        QualifiedType: "eml23.LocalEngineering2dCrs",
        Title: "Local engineering 2D CRS",
        Uuid: "b580ddfe-d740-4f5b-bf9c-7fbb9d191d1a"
      }
    };

    const faultFeature: SimpleJson<resqml22.BoundaryFeature> = {
      $type: "resqml22.BoundaryFeature",
      SchemaVersion: "2.2",
      Uuid: faultFeatureUuid,
      Citation: citation("Fault feature"),
      IsWellKnown: false
    };
    faultInterpretation = {
      $type: "resqml22.FaultInterpretation",
      SchemaVersion: "2.2",
      Uuid: faultInterpretationUuid,
      Citation: citation(fixtureTitles.faultInterpretation),
      Domain: "time",
      InterpretedFeature: dataObjectReference(
        "resqml22.BoundaryFeature",
        faultFeatureUuid,
        "Fault feature",
        faultFeature
      )
    } as SimpleJson<resqml22.FaultInterpretation>;

    const binGridFeature: SimpleJson<resqml22.SeismicLatticeFeature> = {
      $type: "resqml22.SeismicLatticeFeature",
      SchemaVersion: "2.2",
      Uuid: binGridFeatureUuid,
      Citation: citation(fixtureTitles.seismicSurveyFeature),
      IsWellKnown: false
    };
    const binGridInterpretation: SimpleJson<resqml22.GenericFeatureInterpretation> =
      {
        $type: "resqml22.GenericFeatureInterpretation",
        SchemaVersion: "2.2",
        Uuid: binGridInterpretationUuid,
        Citation: citation(fixtureTitles.seismicSurveyInterpretation),
        Domain: "time",
        InterpretedFeature: dataObjectReference(
          "resqml22.SeismicLatticeFeature",
          binGridFeatureUuid,
          fixtureTitles.seismicSurveyFeature,
          binGridFeature
        )
      } as SimpleJson<resqml22.GenericFeatureInterpretation>;
    const binGrid: SimpleJson<resqml22.Grid2dRepresentation> = {
      $type: "resqml22.Grid2dRepresentation",
      SchemaVersion: "2.2",
      Uuid: fixtureUuids.binGrid,
      Citation: citation(fixtureTitles.binGrid),
      RepresentedObject: dataObjectReference(
        "resqml22.GenericFeatureInterpretation",
        binGridInterpretationUuid,
        fixtureTitles.seismicSurveyInterpretation,
        binGridInterpretation
      ),
      SurfaceRole: "map",
      FastestAxisCount: 2,
      SlowestAxisCount: 2,
      Geometry: {
        $type: "resqml22.PointGeometry",
        LocalCrs: dataObjectReference(
          "eml23.LocalEngineeringCompoundCrs",
          fixtureUuids.localCrs,
          fixtureTitles.localCrs,
          localCrs
        ),
        Points: {
          $type: "resqml22.Point3dLatticeArray",
          Origin: {
            $type: "resqml22.Point3d",
            Coordinate1: 0,
            Coordinate2: 0,
            Coordinate3: 0
          },
          Dimension: [
            {
              $type: "resqml22.Point3dLatticeDimension",
              Direction: {
                $type: "resqml22.Point3d",
                Coordinate1: 1,
                Coordinate2: 0,
                Coordinate3: 0
              },
              Spacing: {
                $type: "eml23.FloatingPointConstantArray",
                Count: 1,
                Value: 1
              }
            },
            {
              $type: "resqml22.Point3dLatticeDimension",
              Direction: {
                $type: "resqml22.Point3d",
                Coordinate1: 0,
                Coordinate2: 1,
                Coordinate3: 0
              },
              Spacing: {
                $type: "eml23.FloatingPointConstantArray",
                Count: 1,
                Value: 1
              }
            }
          ]
        }
      }
    };

    const seismicLineFeature: SimpleJson<resqml22.SeismicLineSetFeature> = {
      $type: "resqml22.SeismicLineSetFeature",
      SchemaVersion: "2.2",
      Uuid: seismicLineFeatureUuid,
      Citation: citation(fixtureTitles.seismicLine),
      IsWellKnown: false
    };
    const seismicLineInterpretation: SimpleJson<resqml22.GenericFeatureInterpretation> =
      {
        $type: "resqml22.GenericFeatureInterpretation",
        SchemaVersion: "2.2",
        Uuid: seismicLineInterpretationUuid,
        Citation: citation("Seismic Line interpretation"),
        Domain: "time",
        InterpretedFeature: dataObjectReference(
          "resqml22.SeismicLineSetFeature",
          seismicLineFeatureUuid,
          fixtureTitles.seismicLine,
          seismicLineFeature
        )
      } as SimpleJson<resqml22.GenericFeatureInterpretation>;
    const seismicLine: SimpleJson<resqml22.PolylineRepresentation> = {
      $type: "resqml22.PolylineRepresentation",
      SchemaVersion: "2.2",
      Uuid: seismicLineUuid,
      Citation: citation(fixtureTitles.seismicLine),
      RepresentedObject: dataObjectReference(
        "resqml22.GenericFeatureInterpretation",
        seismicLineInterpretationUuid,
        "Seismic Line interpretation",
        seismicLineInterpretation
      ),
      IsClosed: false,
      NodePatchGeometry: {
        $type: "resqml22.PointGeometry",
        LocalCrs: dataObjectReference(
          "eml23.LocalEngineeringCompoundCrs",
          fixtureUuids.localCrs,
          fixtureTitles.localCrs,
          localCrs
        ),
        Points: {
          $type: "resqml22.Point3dLatticeArray",
          Origin: {
            $type: "resqml22.Point3d",
            Coordinate1: 0,
            Coordinate2: 0,
            Coordinate3: 0
          },
          Dimension: [
            {
              $type: "resqml22.Point3dLatticeDimension",
              Direction: {
                $type: "resqml22.Point3d",
                Coordinate1: 1,
                Coordinate2: 0,
                Coordinate3: 0
              },
              Spacing: {
                $type: "eml23.FloatingPointConstantArray",
                Count: 1,
                Value: 1
              }
            }
          ]
        }
      }
    };

    setObject("BoundaryFeature", faultFeatureUuid, faultFeature);
    setObject("FaultInterpretation", faultInterpretationUuid, faultInterpretation);
    setObject("SeismicLatticeFeature", binGridFeatureUuid, binGridFeature);
    setObject(
      "GenericFeatureInterpretation",
      binGridInterpretationUuid,
      binGridInterpretation
    );
    setObject("Grid2dRepresentation", fixtureUuids.binGrid, binGrid);
    setObject("SeismicLineSetFeature", seismicLineFeatureUuid, seismicLineFeature);
    setObject(
      "GenericFeatureInterpretation",
      seismicLineInterpretationUuid,
      seismicLineInterpretation
    );
    setObject("PolylineRepresentation", seismicLineUuid, seismicLine);
  });

  it("uses the RESQML LineRole as RepresentationRole when the PolylineSet has one", async () => {
    const uuid = fixtureUuids.nonSeismicRepresentation;

    const representation = {
      ...createRepresentation(uuid, fixtureTitles.nonSeismicRepresentation, {}),
      LineRole: "fault center line"
    };

    const fault = await initFault(uuid, representation);

    expect(fault.data.RepresentationRole).toBe(
      "test:reference-data--RepresentationRole:FaultCenterLine:"
    );
  });

  it("converts a non-seismic PolylineSet", async () => {
    const uuid = fixtureUuids.nonSeismicRepresentation;
    const representation = createRepresentation(
      uuid,
      fixtureTitles.nonSeismicRepresentation,
      {}
    );

    const fault = await initFault(uuid, representation);

    expect(fault.data.BinGridID).toBeUndefined();
    expect(fault.data.InterpretationName).toBe("Fault interpretation");
    generalExpectations(fault);
  });

  it("converts a 3D seismic PolylineSet and links its seismic bin grid", async () => {
    const uuid = fixtureUuids.seismic3dRepresentation;
    const representation = createRepresentation(
      uuid,
      fixtureTitles.seismic3dRepresentation,
      {
        SeismicCoordinates: {
          $type: "resqml22.Seismic3dCoordinates",
          SeismicSupport: {
            $type: "eml23.DataObjectReference",
            QualifiedType: "resqml22.Grid2dRepresentation",
            Title: fixtureTitles.binGrid,
            Uuid: fixtureUuids.binGrid
          }
        }
      }
    );

    const fault = await initFault(uuid, representation);

    expect(fault.data.BinGridID).toBe(
      `test:work-product-component--SeismicBinGrid:${fixtureUuids.binGrid}:`
    );
    expect(fault.data.InterpretationName).toBe("Fault interpretation");
    generalExpectations(fault);
  });

  it("converts a 2D seismic PolylineSet and links its seismic line", async () => {
    const uuid = fixtureUuids.seismic2dRepresentation;
    const representation = createRepresentation(
      uuid,
      fixtureTitles.seismic2dRepresentation,
      {
        SeismicCoordinates: {
          $type: "resqml22.Seismic2dCoordinates",
          SeismicSupport: {
            $type: "eml23.DataObjectReference",
            QualifiedType: "resqml22.PolylineRepresentation",
            Title: fixtureTitles.seismicLine,
            Uuid: seismicLineUuid
          }
        }
      }
    );

    const fault = await initFault(uuid, representation);

    expect(fault.data.BinGridID).toBeUndefined();
    expect(fault.data.InterpretationName).toBe("Fault interpretation");
    generalExpectations(fault);
  });
});

describe("RESQML representation type and role mapping", () => {
  const context = new OSDUContext("test", "test");

  it.each([
    ["resqml20.obj_NonSealedSurfaceFrameworkRepresentation", "NonSealedSurfaceFramework"],
    ["resqml22.NonSealedSurfaceFrameworkRepresentation", "NonSealedSurfaceFramework"],
    ["resqml20.obj_SealedSurfaceFrameworkRepresentation", "SealedSurfaceFramework"],
    ["resqml20.obj_PolylineSetRepresentation", "PolylineSet"],
    ["resqml22.PolylineRepresentation", "Polyline"],
    ["resqml20.obj_Grid2dRepresentation", "Regular2DGrid"],
    ["resqml22.TriangulatedSetRepresentation", "TriangulatedSurface"]
  ])("maps %s to RepresentationType %s", (xmlType, expected) => {
    expect(
      ResqmlWorkProductComponent.resqmlRepTypeToOsduRepType(xmlType, context)
    ).toBe(`test:reference-data--RepresentationType:${expected}:`);
  });

  it("maps an unknown representation type to undefined", () => {
    expect(
      ResqmlWorkProductComponent.resqmlRepTypeToOsduRepType(
        "resqml20.obj_Grid2dSetRepresentation",
        context
      )
    ).toBeUndefined();
  });

  it("derives RepresentationRole from SurfaceRole or LineRole, else the fallback", () => {
    const converter = new SeismicFaultOSDU(
      {
        $type: "resqml20.obj_TriangulatedSetRepresentation",
        Citation: { Title: "Fault surface", Originator: "Unit test" }
      } as any,
      context
    );
    expect(converter.resqmlRoleToOsduRepRole({ SurfaceRole: "pick" })).toBe("Pick");
    expect(converter.resqmlRoleToOsduRepRole({ SurfaceRole: "map" }, "FaultSticks")).toBe("Map");
    expect(converter.resqmlRoleToOsduRepRole({ LineRole: "fault center line" })).toBe(
      "FaultCenterLine"
    );
    expect(converter.resqmlRoleToOsduRepRole({}, "FaultSticks")).toBe("FaultSticks");
    expect(converter.resqmlRoleToOsduRepRole({})).toBeUndefined();
  });
});
