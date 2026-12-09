import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import GenerateApis, { GenerateApisSection } from "../../extension-src/entrypoints/popup/GenerateApis.tsx";

test("the popup renders no API generation section while loading or without eligible sites", () => {
  expect(renderToStaticMarkup(<GenerateApis available />)).toBe("");
  expect(renderToStaticMarkup(<GenerateApisSection candidates={{ sites: [] }} />)).toBe("");
});
