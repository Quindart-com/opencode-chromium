import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import GenerateApis from "../../extension-src/entrypoints/popup/GenerateApis.tsx";

test("the generation prompt stays hidden until the active site has been checked", () => {
  expect(renderToStaticMarkup(<GenerateApis />)).toBe("");
});
