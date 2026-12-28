import * as fs from "fs";
import * as path from "path";
import {
    h5DtypeToTypedArrayName,
    resolveH5wasmNodeEntry
} from "../lib/restApi/write-etp.module/EpcUpload.controller";

describe("EpcUpload h5 helpers", () => {
    describe("h5DtypeToTypedArrayName", () => {
        it.each([
            ["<f4", "Float32Array"],
            [">f4", "Float32Array"],
            ["<f8", "Float64Array"],
            ["<i1", "Int8Array"],
            ["|u1", "Uint8Array"],
            ["<i2", "Int16Array"],
            ["<u2", "Uint16Array"],
            ["<i4", "Int32Array"],
            ["<u4", "Uint32Array"],
            ["<i8", "BigInt64Array"],
            ["<u8", "BigUint64Array"],
        ])("maps %s to %s", (dtype, expected) => {
            expect(h5DtypeToTypedArrayName(dtype)).toBe(expected);
        });

        it("falls back to Float64Array for compound / unknown dtypes", () => {
            expect(h5DtypeToTypedArrayName({ compound: true })).toBe("Float64Array");
            expect(h5DtypeToTypedArrayName("<S16")).toBe("Float64Array");
        });
    });

    describe("resolveH5wasmNodeEntry", () => {
        it("locates h5wasm's node entry on disk", () => {
            const entry = resolveH5wasmNodeEntry();
            expect(path.isAbsolute(entry)).toBe(true);
            expect(entry.endsWith(path.join("h5wasm", "dist", "node", "hdf5_hl.js"))).toBe(true);
            expect(fs.existsSync(entry)).toBe(true);
        });
    });
});
