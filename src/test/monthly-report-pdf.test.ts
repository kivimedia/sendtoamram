// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { build } from "esbuild";
import * as fontkit from "fontkit";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { pathToFileURL } from "url";

// The live site runs a single bundled ESM file, where __dirname does not exist: every report
// answered 500 there while it worked in dev. So this test bundles the report the way
// scripts/build-api.mjs does, and runs it away from the repo folder.

const DOCS = [
  { vendor: "Meta Ads", amountCents: 65000, currency: "USD", issuedAt: "2026-11-23", category: "", status: "PENDING" },
  { vendor: "Google Ads", amountCents: 1033449, currency: "ILS", issuedAt: "2026-11-30", category: "", status: "PENDING" },
];

let dir: string;
const cwd = process.cwd();

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "amram-pdf-"));
  await build({
    entryPoints: ["server/services/pdf.ts"],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(dir, "pdf.mjs"),
    banner: { js: `import { createRequire } from "module";\nconst require = createRequire(import.meta.url);` },
  });
  cpSync("server/assets", path.join(dir, "assets"), { recursive: true });
}, 120_000);

afterAll(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

describe("the monthly report PDF", () => {
  it("is built by the bundled site, on one page", async () => {
    const { generateMonthlyReport } = await import(/* @vite-ignore */ pathToFileURL(path.join(dir, "pdf.mjs")).href);
    const pdf: Buffer = await generateMonthlyReport("b", "2026-11", "Magic Matan", "עמרם", DOCS);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.toString("latin1").match(/\/Type \/Page\b(?!s)/g)).toHaveLength(1);
  }, 60_000);

  it("uses a font that has English, digits and Hebrew, not empty boxes", () => {
    const fonts = readdirSync("server/assets").filter((f) => f.endsWith(".ttf"));
    expect(fonts).toHaveLength(1);
    const font = fontkit.openSync(path.join("server/assets", fonts[0])) as fontkit.Font;
    const missing = [..."AZaz09#|:+-.,/—₪$€£אתםץ"].filter((c) => !font.hasGlyphForCodePoint(c.codePointAt(0)!));
    expect(missing).toEqual([]);
  });

  it("keeps a Hebrew name of several words in reading order", async () => {
    const { hebrewWordOrder } = await import("../../server/services/pdf");
    expect(hebrewWordOrder("Business: עסק לדוגמה בעמ 2026")).toBe("Business: בעמ לדוגמה עסק 2026");
    expect(hebrewWordOrder("Magic Matan")).toBe("Magic Matan");
  });
});
