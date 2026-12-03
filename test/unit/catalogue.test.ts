import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TOOLSETS, type AnyTool } from "../../src/mcp/define";

/**
 * Structural checks on every tool module. Each file is loaded on its own, so
 * one broken module fails only its own test.
 */
const modules = (
  import.meta as unknown as { glob(pattern: string): Record<string, () => Promise<unknown>> }
).glob("../../src/mcp/tools/*.ts");

function toolsOf(mod: Record<string, unknown>): AnyTool[] {
  return Object.values(mod)
    .filter((value): value is AnyTool[] => Array.isArray(value))
    .flat();
}

for (const [path, load] of Object.entries(modules)) {
  const file = path.split("/").pop()!;
  if (file === "index.ts") continue;

  describe(file, () => {
    it("exports well-formed tools", async () => {
      const tools = toolsOf((await load()) as Record<string, unknown>);
      expect(tools.length).toBeGreaterThan(0);

      const seen = new Set<string>();
      for (const tool of tools) {
        const where = `${file}:${tool.name}`;
        expect(tool.name, where).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
        expect(seen.has(tool.name), `${where} is defined twice`).toBe(false);
        seen.add(tool.name);

        expect(tool.title.length, `${where} title`).toBeGreaterThan(2);
        expect(tool.title.length, `${where} title`).toBeLessThanOrEqual(80);
        expect(tool.description.length, `${where} description`).toBeGreaterThanOrEqual(20);
        expect(tool.description.length, `${where} description`).toBeLessThanOrEqual(700);
        expect(TOOLSETS as readonly string[], `${where} toolset`).toContain(tool.toolset);
        expect(["read", "write", "delete"], `${where} access`).toContain(tool.access);
        expect(typeof tool.run, where).toBe("function");

        const schema = z.toJSONSchema(tool.schema, { io: "input" }) as {
          type?: string;
          properties?: Record<string, { description?: string }>;
        };
        expect(schema.type, where).toBe("object");
        for (const [name, property] of Object.entries(schema.properties ?? {})) {
          expect(name, `${where} argument name`).toMatch(/^[a-z][a-z0-9_]*$/);
          expect(property.description, `${where} argument "${name}" needs a description`).toBeTruthy();
        }
        expect("confirm" in (schema.properties ?? {}), `${where}: confirm is only for deletes`).toBe(tool.access === "delete");
      }
    });
  });
}

describe("catalogue", () => {
  it("has globally unique tool names", async () => {
    const { ALL_TOOLS, TOOLS_BY_NAME } = await import("../../src/mcp/tools");
    expect(TOOLS_BY_NAME.size).toBe(ALL_TOOLS.length);
  });
});
