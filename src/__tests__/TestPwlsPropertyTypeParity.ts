// Copyright 2026 Petroniq, Inc.
// SPDX-License-Identifier: Apache-2.0

import catalogue from "../lib/jsonTypes/PwlsProperties.json";
import { getPropertyTypeIDFromResqmlAlias } from "../lib/jsonTypes/PropertyTypes";
import {
  getParentPropertyTypeId,
  getPropertyHierarchy,
  getPropertyTypeIdForProperty
} from "../lib/jsonTypes/PwlsCurveCatalog";

const properties: ReadonlyArray<{
  property: string;
  propertyTypeId?: string;
  parentPropertyTypeId?: string;
}> = catalogue.properties;

describe("PWLS PropertyType UUIDs", () => {
  it("agrees with the manifest for every bundled property name", () => {
    const missing: string[] = [];
    for (const { property, propertyTypeId } of properties) {
      const manifestId = getPropertyTypeIDFromResqmlAlias(property);
      expect({ property, id: manifestId }).toEqual({ property, id: propertyTypeId });
      expect(getPropertyTypeIdForProperty(property.toUpperCase())).toBe(manifestId);
      expect(getPropertyHierarchy(property)[0].propertyTypeId).toBe(manifestId);
      if (!manifestId) missing.push(property);
    }
    expect(missing.sort()).toEqual(["attenuation gain", "penetration per rotation"]);
  });

  it("preserves the explicit parent UUIDs from the PWLS dictionary", () => {
    for (const { property, parentPropertyTypeId } of properties) {
      expect(getParentPropertyTypeId(property)).toBe(parentPropertyTypeId);
    }
    // "volume per volume" (the parent label of "volume fraction") resolves to "volume fraction" in the manifest.
    expect(getParentPropertyTypeId("volume fraction")).not.toBe(
      getPropertyTypeIdForProperty("volume fraction")
    );
  });

  it("still resolves RESQML-only property types and leaves unknown names unresolved", () => {
    const manifestId = getPropertyTypeIDFromResqmlAlias("continuous");
    expect(manifestId).toBeDefined();
    expect(getPropertyTypeIdForProperty("continuous")).toBe(manifestId);
    expect(getPropertyTypeIdForProperty("unknown property type for test")).toBeUndefined();
  });

  it("does not return a stale UUID duplicated in the PWLS catalogue", () => {
    const property = "bulk density";
    const manifestId = getPropertyTypeIDFromResqmlAlias(property);
    expect(manifestId).toBeDefined();

    try {
      jest.isolateModules(() => {
        jest.doMock("../lib/jsonTypes/PwlsProperties.json", () => ({
          ...catalogue,
          properties: properties.map(entry => entry.property === property
            ? { ...entry, propertyTypeId: "00000000-0000-4000-8000-000000000001" }
            : entry)
        }));

        const pwls = jest.requireActual<typeof import("../lib/jsonTypes/PwlsCurveCatalog")>(
          "../lib/jsonTypes/PwlsCurveCatalog"
        );
        expect({
          direct: pwls.getPropertyTypeIdForProperty(property),
          hierarchy: pwls.getPropertyHierarchy(property)[0].propertyTypeId
        }).toEqual({ direct: manifestId, hierarchy: manifestId });
      });
    } finally {
      jest.dontMock("../lib/jsonTypes/PwlsProperties.json");
    }
  });
});
