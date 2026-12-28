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

/**
 * Shared boundary for every `RegExp` that is built from a variable.
 *
 * Two distinct cases exist in the code base and each has one helper:
 *
 *  - {@link escapeRegExp}: a *literal* (element name, type name, attribute
 *    name) is interpolated into a fixed pattern. Escaping guarantees the value
 *    cannot alter the pattern's structure (CWE-185 / CWE-1333).
 *  - {@link compileUserRegex}: the *whole pattern* is caller-supplied (Cypher
 *    `=~`, SPARQL `REGEX`, validation rule `matches`, ...). The pattern is
 *    length-capped and screened for nested quantifiers, the classic source of
 *    catastrophic backtracking, before being compiled.
 */

/** Escape a literal so it matches itself inside a RegExp. */
export function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Default upper bound for caller-supplied patterns. */
export const DEFAULT_MAX_PATTERN_LENGTH = 512;

/**
 * A quantified group (or class/wildcard) that is itself quantified, e.g.
 * `(a+)+`, `(\w*)*`, `([^x]+){2,}`. These are the patterns that backtrack
 * exponentially on non-matching input.
 */
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[*+}](?:[^()\\]|\\.)*\)\s*[*+{]/;

/**
 * Compile a caller-supplied pattern, or return `undefined` when the pattern
 * is too long, structurally unsafe or syntactically invalid. Callers treat
 * `undefined` as "does not match" (or raise their own 4xx), never as an
 * exception path.
 */
export function compileUserRegex(
  pattern: string,
  flags = "",
  maxLength = DEFAULT_MAX_PATTERN_LENGTH
): RegExp | undefined {
  if (pattern.length > maxLength) return undefined;
  if (NESTED_QUANTIFIER.test(pattern)) return undefined;
  try {
    return new RegExp(pattern, flags);
  } catch {
    return undefined;
  }
}
