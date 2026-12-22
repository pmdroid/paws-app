import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const css = readFileSync(join(import.meta.dir, "theme.css"), "utf8");
const settingsCss = readFileSync(join(import.meta.dir, "settings.css"), "utf8").replace(
  /\/\*[^]*?\*\//g,
  "",
);

function tokens(selector: string): Map<string, string> {
  const match = new RegExp(`^${selector.replace(/\./g, "\\.")} \\{([^}]*)\\}`, "m").exec(css);
  if (!match?.[1]) throw new Error(`no ${selector} block in theme.css`);
  const values = new Map<string, string>();
  for (const [, name, value] of match[1].matchAll(/(--[\w-]+):\s*([^;]+);/g)) {
    if (name && value) values.set(name, value.trim());
  }
  return values;
}

function hex(value: string | undefined): [number, number, number] {
  const match = /^#([0-9a-f]{6})$/i.exec(value ?? "");
  if (!match?.[1]) throw new Error(`not a six-digit hex color: ${value}`);
  const n = Number.parseInt(match[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(color: string | undefined): number {
  const [r, g, b] = hex(color).map((channel) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string | undefined, b: string | undefined): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const defaults = tokens(":root");

for (const [theme, values] of [
  ["light", defaults],
  ["dark", new Map([...defaults, ...tokens("html.dark")])],
] as const) {
  describe(`${theme} theme tokens`, () => {
    function resolve(name: string): string | undefined {
      const value = values.get(name);
      const alias = /^var\((--[\w-]+)\)$/.exec(value ?? "")?.[1];
      return alias ? resolve(alias) : value;
    }

    for (const [surface, text] of [
      ["--g0", ["--g7", "--g8", "--g9", "--accent-hover"]],
      ["--g1", ["--g7", "--g8", "--g9"]],
      ["--g2", ["--g7", "--g8", "--g9"]],
      ["--g3", ["--g8", "--g9"]],
      ["--accent-bg", ["--accent-fg", "--g7", "--g8", "--g9"]],
      ["--wait-bg", ["--wait-text", "--g8", "--g9"]],
      ["--bad-bg", ["--bad-text", "--g8", "--g9"]],
      ["--main", ["--main-foreground"]],
      ...["--background", "--secondary-background"].map(
        (background) =>
          [
            background,
            [
              "--foreground",
              "--muted-foreground",
              "--subtle-foreground",
              ...[
                "running",
                "verifying",
                "awaiting",
                "ok",
                "failed",
                "recovering",
                "live",
                "warn",
              ].map((state) => `--state-${state}`),
            ],
          ] as const,
      ),
    ] as const) {
      for (const name of text) {
        test(`${name} on ${surface} reaches 4.5:1`, () => {
          expect(contrast(resolve(name), resolve(surface))).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  });
}

test("dashboard design rules use tokens for color, type, radii and shadows", () => {
  const colorToken =
    /var\(--(?:g[0-9]|accent(?:-bg|-fg|-hover)?|on-accent|wait(?:-bg|-text)?|ok(?:-text)?|bad(?:-bg|-text)?)\)/g;
  const typeToken = /var\(--t-(?:meta|body|head|title)\)/;
  const inspected = [];
  for (const [, selector, body] of `${css}${settingsCss}`.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/\.(?:ds|settings)-/.test(selector ?? "") || !body) continue;
    inspected.push(selector);
    for (const declaration of body.split(";")) {
      const [property, value] = declaration.trim().split(/:\s*/, 2);
      if (!value) continue;
      if (property === "font" || property === "font-size") {
        expect(value).toMatch(typeToken);
      } else if (property?.endsWith("radius")) {
        expect(value).toMatch(/^var\(--radius-(?:s|m|round|choice)\)$/);
      } else if (property?.endsWith("shadow")) {
        expect(value).toBe("var(--pop-shadow)");
      } else if (
        property &&
        /^(?:.*color|background.*|border.*|outline.*|fill|stroke)$/.test(property)
      ) {
        const remainder = value
          .replace(colorToken, "")
          .replace(/[\d.]+px/g, "")
          .trim();
        expect(remainder).toMatch(
          /^(?:(?:solid|dashed|none|transparent|currentColor|inherit|[\d.]+)\s*)*$/,
        );
      }
    }
  }
  expect(inspected.length).toBeGreaterThan(10);
});
