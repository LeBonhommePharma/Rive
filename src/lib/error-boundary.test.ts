import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import vm from "node:vm";
import ts from "typescript";

type VNode = { type: unknown; props: Record<string, unknown> };
type Boundary = (props: { error: Error; reset: () => void }) => VNode;

const app = (path: string) => new URL(`../${path}`, import.meta.url);
const jsx = (type: unknown, props: Record<string, unknown>): VNode => ({ type, props });

function load(path: string): Record<string, unknown> {
  const { outputText } = ts.transpileModule(readFileSync(app(path), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
  });
  const exports: Record<string, unknown> = {};
  vm.runInNewContext(outputText, {
    exports,
    require(id: string) {
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (id === "./globals.css") return {};
      assert.ok(id.startsWith("@/"), `Unexpected import: ${id}`);
      return load(`${id.slice(2)}.tsx`);
    },
  });
  return exports;
}

/** Every element the tree draws, with function components called. */
function elements(node: unknown): VNode[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== "object" || !("props" in node)) return [];
  const element = node as VNode;
  if (typeof element.type === "function") return elements(element.type(element.props));
  return [element, ...elements(element.props.children)];
}

for (const file of ["error.tsx", "global-error.tsx"]) {
  describe(`src/app/${file}`, () => {
    let retries = 0;
    const draw = () => elements((load(`app/${file}`).default as Boundary)({
      error: Object.assign(new Error("ENOENT /srv/secret/atlas.json"), { digest: "digest-42" }),
      reset: () => { retries += 1; },
    }));

    it("is a client component, which is the only kind Next.js accepts there", () => {
      assert.match(readFileSync(app(`app/${file}`), "utf8"), /^"use client";/);
    });

    it("tells the rider in French, without the error itself", () => {
      const drawn = JSON.stringify(draw());
      assert.match(drawn, /Un problème inattendu empêche d’afficher cette page/);
      assert.doesNotMatch(drawn, /ENOENT|secret|digest-42/);
    });

    it("offers a retry that asks Next.js to draw the page again, and a link to the static atlas", () => {
      const button = draw().find((node) => node.type === "button");
      assert.equal(button?.props.children, "Réessayer");
      (button?.props.onClick as () => void)();
      assert.equal(retries, 1);
      const href = String(draw().find((node) => node.type === "a")?.props.href);
      assert.ok(existsSync(app(`../public${href}`)), href);
    });
  });
}

it("global-error.tsx brings its own document, since it replaces the root layout", () => {
  const drawn = elements((load("app/global-error.tsx").default as Boundary)({ error: new Error("x"), reset: () => {} }));
  assert.deepEqual(drawn.slice(0, 2).map((node) => node.type), ["html", "body"]);
  assert.equal(drawn[0].props.lang, "fr");
});
