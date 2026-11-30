// Writes the runtime OpenAPI spec to docs/api/openapi.json - a LOCAL artifact:
// docs/ is gitignored and never ships with the repo.
//
// 2026-11-28: the CI drift gate this used to feed was removed together with the
// docs job, so nothing validates this file automatically any more. Run it only
// when you want a local JSON copy to diff against; keep the output
// deterministic (no timestamps, no environment-derived values) so the manual
// diff stays readable.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { OPENAPI_SPEC } from "../../src/lib/openapi/spec";

const out = resolve(process.cwd(), "docs/api/openapi.json");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(OPENAPI_SPEC, null, 2)}\n`);
console.log(`[openapi] wrote ${out}`);
