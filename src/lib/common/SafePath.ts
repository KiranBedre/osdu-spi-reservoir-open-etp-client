// ============================================================================
// Copyright 2026 Open Group. All rights reserved.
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

import path from "path";

/**
 * Path-traversal boundary (CWE-22) for file names that are derived from data
 * (type names, dataspace names, directory listings, ...).
 *
 * Joins `segments` onto `baseDir` and returns the absolute result, throwing
 * when the resolved path escapes `baseDir` (e.g. via `..` or an absolute
 * segment). Every file written or read under a data-derived name must go
 * through this helper instead of a bare `path.join`.
 */
export function resolveWithin(baseDir: string, ...segments: string[]): string {
  const root = path.resolve(baseDir);
  const target = path.resolve(root, ...segments);
  const rel = path.relative(root, target);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing path '${segments.join("/")}' - it resolves outside '${root}'`
    );
  }
  return target;
}
