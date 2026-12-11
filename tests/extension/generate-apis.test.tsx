import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import GenerateApis from "../../extension-src/entrypoints/popup/GenerateApis.tsx";

test("the popup renders no API generation section while loading", () => {
  expect(renderToStaticMarkup(<GenerateApis available />)).toBe("");
});
