// ============================================================================
// Copyright 2019-2026 Open ETP Client contributors. All rights reserved.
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
 * OSDU collaboration context (`x-collaboration` header) — format and scope rule.
 *
 * The OSDU Storage / Project-and-Workflow services (PWS) accept the header as
 * a comma separated `key=value` list: `id=<uuid>,application=<name>`. Records
 * written with it live in the collaboration project's *work-in-progress*
 * namespace; records read with it resolve to the WIP version when one exists.
 *
 * Scope rule (one rule, applied by {@link OSDUContext}):
 * - `collaboration` scope — the records a build *emits* (its writes and the
 *   existence checks of its own ids). These may be WIP and carry the header.
 * - `shared` scope — anything resolved from the system of record: reference
 *   data, referenced master-data, DMS registrations. Never tagged, otherwise a
 *   collaboration would hide shared CRS / units / wells from the build.
 */

export const COLLABORATION_APPLICATION = "rddms";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_VALUE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*=[^,=]+$/;

/** Which catalog namespace an OSDU request is made against. */
export type OsduRecordScope = "shared" | "collaboration";

export interface CollaborationContext {
  id: string;
  application: string;
  [key: string]: string;
}

/** `id=<uuid>,application=<name>` — the only form sent upstream. */
export const formatCollaborationHeader = (
  id: string,
  application: string = COLLABORATION_APPLICATION
): string => `id=${id},application=${application}`;

/**
 * Parse an inbound `x-collaboration` value. Accepted forms, all normalised to
 * the OSDU key=value list:
 * - `id=<uuid>,application=<name>[,k=v…]` (OSDU, passed through)
 * - `<uuid>` (shorthand; application defaults to `rddms`)
 * - `{"id":"<uuid>"}` (legacy value of the removed S4 auto-header, so M27
 *   clients that copied it keep working)
 * Returns `undefined` for an empty value, throws on anything else.
 */
export const parseCollaborationHeader = (
  raw: string | undefined
): CollaborationContext | undefined => {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  if (UUID_PATTERN.test(value)) {
    return { id: value.toLowerCase(), application: COLLABORATION_APPLICATION };
  }
  if (value.startsWith("{")) {
    let legacy: { id?: unknown; application?: unknown };
    try {
      legacy = JSON.parse(value);
    } catch {
      throw new Error("x-collaboration: malformed JSON");
    }
    if (typeof legacy.id !== "string" || !UUID_PATTERN.test(legacy.id)) {
      throw new Error("x-collaboration: JSON form needs a uuid `id`");
    }
    return {
      id: legacy.id.toLowerCase(),
      application:
        typeof legacy.application === "string" && legacy.application
          ? legacy.application
          : COLLABORATION_APPLICATION
    };
  }
  const ctx: Record<string, string> = {};
  for (const part of value.split(",")) {
    const kv = part.trim();
    if (!KEY_VALUE_PATTERN.test(kv)) {
      throw new Error(
        `x-collaboration: expected \`id=<uuid>,application=<name>\`, got '${part.trim()}'`
      );
    }
    const i = kv.indexOf("=");
    ctx[kv.slice(0, i)] = kv.slice(i + 1).trim();
  }
  if (!ctx.id || !UUID_PATTERN.test(ctx.id)) {
    throw new Error("x-collaboration: `id` must be a uuid");
  }
  ctx.id = ctx.id.toLowerCase();
  ctx.application = ctx.application || COLLABORATION_APPLICATION;
  return ctx as CollaborationContext;
};

/** Normalised header value (`id=…,application=…[,k=v…]`) or undefined. */
export const normalizeCollaborationHeader = (
  raw: string | undefined
): string | undefined => {
  const ctx = parseCollaborationHeader(raw);
  if (!ctx) {
    return undefined;
  }
  const { id, application, ...rest } = ctx;
  return [
    formatCollaborationHeader(id, application),
    ...Object.entries(rest).map(([k, v]) => `${k}=${v}`)
  ].join(",");
};

/** OSDU record ids of the reference-data group (always `shared` scope). */
export const isReferenceDataId = (id: string): boolean =>
  id.includes(":reference-data--");

/** Scope under which an emitted/checked record id is addressed. */
export const scopeOfRecordId = (id: string): OsduRecordScope =>
  isReferenceDataId(id) ? "shared" : "collaboration";
